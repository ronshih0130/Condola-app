"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "@/i18n/errors";
import { brandV4InviteCopy } from "@/i18n/lanes/brand-v4-invite";
import { inviteAcceptCopy } from "@/i18n/lanes/brand-v3-invite-accept";
import { joinEmailCopy } from "@/i18n/lanes/join-email-code";
import { isJoinAnswer, type JoinAnswer } from "@/lib/join-code";
import { actionAcceptTeamJoin, actionDescribeTeamJoin, actionResumeTeamJoin } from "@/server/auth-actions";
import { AuthBrand, BrandImage } from "./brand";
import { LegalConsentCheckbox } from "./consent-check";
import { PasswordFields } from "./password-field";
import { JoinCodeCard, joinErrorText, lineAccountText, useSecondsLeft } from "./join-code-card";
import { useLocale, useT } from "./locale";
import { useShownTerms } from "./shown-terms";
import { PasswordFieldsV4 } from "./v4/password";

const LOOK = { title: "", Title: "h2", pri: "btn pri block", txt: "btn ghost block", field: "fg", inp: "inp", error: "alert bad", note: "hint" } as const;
const LOOK_V4 = { title: "b4-h2", Title: "h2", pri: "b4-btn pri wide", txt: "b4-lk", field: "b4-f", inp: "b4-inp", error: "b4-err", note: "b4-help", actionsAfterSubmit: true } as const;

/** Colleagues join by Email only. No sentence here points to another way in, whatever tenants of this company may use. */
const OTHER_WAY = false;

type Description = Awaited<ReturnType<typeof actionDescribeTeamJoin>>;

export function TeamJoin({ shown, brandV2, look }: { shown: string; brandV2?: boolean; look?: "v4" }) {
  const t = useT();
  const locale = useLocale(), css = look ? LOOK_V4 : LOOK, stack = look ? "b4-form" : undefined;
  const [token, setToken] = useState("");
  const [description, setDescription] = useState<Description | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [consentError, setConsentError] = useState(false);
  // PLT-81-AC10: a colleague with a new account gets a code by mail first. The form stays in the page, so what was typed stays.
  const copy = joinEmailCopy(locale), invitation = inviteAcceptCopy(locale);
  const [answer, setAnswer] = useState<JoinAnswer | null>(null);
  const [resumed, setResumed] = useState<{ name: string } | null>(null);
  const [code, setCode] = useState("");
  const [askPassword, setAskPassword] = useState(false);
  const [wrongEmail, setWrongEmail] = useState(false);
  const left = useSecondsLeft(answer);
  const typedIn = useRef<HTMLFormElement | null>(null);
  // No loading anew after a release: the token would have to go into an address again. The form says that it failed.
  const terms = useShownTerms(shown, useCallback(() => setAgreed(false), []), null);
  const { ref: termsRef } = terms;
  const formRef = useCallback((node: HTMLFormElement | null) => { typedIn.current = node; termsRef(node); }, [termsRef]);

  useEffect(() => {
    setAgreed(false);
    setConsentError(false);
  }, [token]);

  useEffect(() => {
    let requestId = 0;

    /** Back from reading the mail: the card of the code that this browser asked for. */
    function resume(id: number) {
      const none = () => { if (id === requestId) setDescription({ ok: false, error: "errors.teamInviteUnavailable" }); };
      void actionResumeTeamJoin().then((found) => {
        if (!found) return none();
        if (id !== requestId) return;
        setToken(found.token);
        setResumed({ name: found.name });
        setAskPassword(true);
        setCode("");
        setAnswer(found.answer);
        setDescription(found.description);
      }, none);
    }

    function read() {
      const id = ++requestId;
      const fragment = new URLSearchParams(window.location.hash.slice(1));
      const captured = fragment.get("t") ?? "";
      window.history.replaceState(window.history.state, "", window.location.pathname);
      setToken(captured);
      setBusy(false);
      setError("");
      setAnswer(null);
      setResumed(null);
      setWrongEmail(false);
      setDescription(null);
      if (!captured) resume(id);
      if (!captured) return;
      void actionDescribeTeamJoin(captured).then(
        (result) => { if (id === requestId) setDescription(result); },
        () => {
          if (id === requestId) {
            setDescription({ ok: false, error: "errors.teamInviteUnavailable" });
          }
        },
      );
    }

    function clear() {
      ++requestId;
      setToken("");
      setBusy(false);
      setError("");
      setDescription({ ok: false, error: "errors.teamInviteUnavailable" });
    }

    // The browser may show the page again as it was left, and leaving has emptied it.
    const shown = (event: PageTransitionEvent) => { if (event.persisted) read(); };
    window.addEventListener("hashchange", read);
    window.addEventListener("pageshow", shown);
    window.addEventListener("pagehide", clear);
    read();
    return () => {
      ++requestId;
      window.removeEventListener("hashchange", read);
      window.removeEventListener("pageshow", shown);
      window.removeEventListener("pagehide", clear);
    };
  }, []);

  const account = (!description?.ok && description?.error === "account") || error === "account";
  const unavailable = error === "errors.teamInviteUnavailable" ||
    (description !== null && !description.ok && !account);
  const roleKeys: Record<string, string> = {
    admin: "i_role_admin",
    manager: "i_role_manager",
    accountant: "i_role_accountant",
    maintenance: "i_role_maintenance",
  };
  const step = answer?.step ?? (description?.ok && description.portal ? "portal_account" : "form"), firm = description?.ok ? description.firm : "";
  const problem = answer ? joinErrorText(answer.error, copy, t, OTHER_WAY) : "";

  /** `from`: the form that was sent, for its password. Without one, the password of the hidden form. */
  async function submit(what: "send" | "resend" | "join" | "signin", from: HTMLFormElement | null = null) {
    if (busy) return;
    const typed = new FormData(typedIn.current ?? undefined), own = from && (askPassword || what === "signin") ? new FormData(from) : typed;
    const value = (fields: FormData, name: string) => String(fields.get(name) ?? "");
    setBusy(true);
    setError("");
    try {
      const result = await terms.send(() => actionAcceptTeamJoin({
        token,
        step: what,
        code,
        name: value(typed, "name"),
        password: value(own, "password"),
        confirm: value(own, "confirm"),
        consent: agreed,
        shown: terms.shown,
      }));
      if (isJoinAnswer(result)) {
        if (result.step === "code") {
          if (what === "send") setAskPassword(false);
          else if (result.error === "mismatch" || result.error === "weak") setAskPassword(true);
          if (what !== "join") setCode("");
        }
        if (result.error === "account") setError("account");
        setAnswer(result);
      } else if (result) setError(result.error ?? "errors.generic");
      else setAnswer(null);
    } catch (failure) {
      // Next redirects must propagate to its client action handler.
      if (typeof failure === "object" && failure !== null && "digest" in failure &&
          String(failure.digest).startsWith("NEXT_REDIRECT")) throw failure;
      setError("errors.generic");
    } finally {
      setBusy(false);
    }
  }
  const failed = error ? <div className={css.error} role="alert">{errorText(t, error)}</div> : null;
  const passwordError = answer?.error === "mismatch" || answer?.error === "weak" ? problem : "";
  const passwordProps = { label: t("i_password"), help: copy.passwordHelp, error: passwordError, invalidConfirm: answer?.error === "mismatch" };
  const body = <>
    <h1 className={look ? "b4-h1" : undefined}>{t("i_team_join_title")}</h1>
    {account ? (
      <>
        <div className={look ? undefined : "alert info"} data-testid="team-account-mismatch">{t("i_team_invite_account")}</div>
        <form action="/api/auth/sign-out?next=/join" method="post">
          <button className={css.pri} type="submit">{t("i_portal_sign_out_continue")}</button>
        </form>
      </>
    ) : unavailable ? (<>
      <div className={look ? undefined : "alert bad"} data-testid="invite-state">{t("i_team_invite_unavailable")}</div>
      {look ? <div className="b4-row b4-gate-lks"><a className="b4-lk" href="/login">{brandV4InviteCopy(locale).haveAccount}</a></div> : null}
    </>
    ) : description?.ok ? (<>
      {look ? <p className="b4-m">{[description.inviter, description.firm, t(roleKeys[description.role])].join(brandV4InviteCopy(locale).roleSep)}</p>
        : <p>{description.inviter} · {description.firm} · {t(roleKeys[description.role])}</p>}
      {wrongEmail ? <>
        <p data-testid="join-wrong-email">{copy.wrongEmail.replaceAll("{company}", firm)}</p>
        <button className={css.txt} type="button" autoFocus onClick={() => setWrongEmail(false)} data-testid="join-back">{copy.back}</button>
      </> : step === "code" ? <form className={stack} data-testid="team-join-code" onSubmit={(event) => {
        event.preventDefault();
        void submit("join", event.currentTarget);
      }}>
        <JoinCodeCard look={css} copy={copy} answer={answer!} identity={null} code={code} onCode={setCode}
          passwords={askPassword ? (look ? <PasswordFieldsV4 {...passwordProps} testId="join-password" /> : <PasswordFields testId="join-password" />) : null}
          error={error ? errorText(t, error) : answer!.error === "hour" || answer!.error === "day" ? "" : problem}
          limit={answer!.blocked ? joinErrorText(answer!.blocked, copy, t, OTHER_WAY) : ""}
          busy={busy} working={t("i_portal_working")} focus={!resumed} onResend={() => void submit("resend")}
          out={{ label: copy.notMine, onClick: () => setWrongEmail(true) }} />
      </form> : step === "exists" ? <form className={stack} data-testid="team-join-exists" onSubmit={(event) => {
        event.preventDefault();
        void submit("signin", event.currentTarget);
      }}>
        <h2 className={look ? css.title : undefined}>{copy.hasAccount}</h2>
        <p>{copy.existsHelp}</p>
        {failed}
        <div className={css.field}>
          <label className={look ? undefined : "f"} htmlFor={look ? "join-existing-email" : undefined}>{t("i_invite_email")}</label>
          <input className={css.inp} id={look ? "join-existing-email" : undefined} name="email" type="email" value={description.email} readOnly autoComplete="username" />
        </div>
        <div className={css.field}>
          <label className={look ? undefined : "f"} htmlFor="join-old-password">{t("i_password")}</label>
          <input className={css.inp} id="join-old-password" name="password" type="password" required autoFocus autoComplete="current-password" data-testid="join-old-password" aria-invalid={look && error === "i_portal_password_wrong" ? true : undefined} />
        </div>
        <button className={css.pri} type="submit" disabled={busy} aria-busy={busy || undefined} data-testid="join-signin">{busy ? t("i_portal_working") : invitation.signin}</button>
        <a className={css.txt} href="/forgot">{t("i_forgot")}</a>
      </form> : step === "line" ? <div className={stack} data-testid="team-join-line">
        <h2 className={look ? css.title : undefined}>{copy.hasAccount}</h2>
        <p role="status">{lineAccountText(copy, firm, OTHER_WAY)}</p>
      </div> : step === "company" || step === "portal_account" ? <p role="status" data-testid="join-cannot">{(step === "company" ? copy.cannotJoin : copy.portalAccount + copy.wrongEmail).replaceAll("{company}", () => firm)}</p> : null}
      <form ref={formRef} key={token} hidden={wrongEmail || step !== "form"} className={stack} data-testid="team-join-form" onInvalidCapture={() => {
        if (!agreed) setConsentError(true);
      }} onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        if (!agreed) {
          setConsentError(true);
          return;
        }
        setConsentError(false);
        void submit("send");
      }}>
        <div className={css.field}>
          <label className={look ? undefined : "f"} htmlFor={look ? "join-email" : undefined}>{t("i_invite_email")}</label>
          <input className={css.inp} id={look ? "join-email" : undefined} type="email" value={description.email} readOnly autoComplete="off" />
          <div className={css.note}>{copy.will}</div>
          <button className={look ? css.txt : "btn ghost sm"} type="button" onClick={() => setWrongEmail(true)} data-testid="join-not-mine">{copy.notMine}</button>
        </div>
        {failed ?? (problem ? <div className={css.error} role="alert">{problem}</div> : null)}
        <div className={css.field}>
          <label className={look ? undefined : "f"} htmlFor={look ? "join-name" : undefined}>{t("i_name")}</label>
          <input className={css.inp} id={look ? "join-name" : undefined} name="name" required autoComplete="name" defaultValue={resumed?.name || description.name} data-testid="accept-name" />
        </div>
        {look ? <PasswordFieldsV4 {...passwordProps} /> : <PasswordFields />}
        <LegalConsentCheckbox
          shown={terms.shown}
          changed={terms.refusal?.change}
          variant="service"
          checked={agreed}
          onChange={setAgreed}
          showError={consentError && !agreed}
          labelTestId="invite-consent-label"
          inputTestId="invite-consent"
          termsTestId="invite-terms"
          privacyTestId="invite-privacy"
          errorTestId="invite-consent-error"
          errorKey="i_reconsent_error"
          look={look}
        />
        <button data-testid="accept-submit" className={css.pri} type="submit" disabled={busy || left > 0} aria-busy={busy || undefined}>
          {busy ? t("i_portal_working") : left > 0 ? copy.waiting.replace("{n}", String(left)) : copy.send}
        </button>
      </form>
    </>
    ) : <p role="status">{t("i_portal_working")}</p>}
  </>;
  if (look) return <><p className="wm"><BrandImage v2 variant="horizontal" locale={locale} alt={invitation.brand} /></p><div className="b4-team-join">{body}</div></>;
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2} />
      <div className="card pad">{body}</div>
    </div>
  );
}
