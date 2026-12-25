"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "@/i18n/errors";
import { inviteAcceptCopy } from "@/i18n/lanes/brand-v3-invite-accept";
import { joinEmailCopy } from "@/i18n/lanes/join-email-code";
import { isJoinAnswer, type JoinAnswer } from "@/lib/join-code";
import { actionAcceptTeamJoin, actionDescribeTeamJoin, actionResumeTeamJoin } from "@/server/auth-actions";
import { AuthBrand } from "./brand";
import { LegalConsentCheckbox } from "./consent-check";
import { PasswordFields } from "./password-field";
import { JoinCodeCard, joinErrorText, lineAccountText, useSecondsLeft } from "./join-code-card";
import { useLocale, useT } from "./locale";
import { useShownTerms } from "./shown-terms";

const LOOK = { title: "", Title: "h2", pri: "btn pri block", txt: "btn ghost block", field: "fg", inp: "inp", error: "alert bad", note: "hint" } as const;

/** Colleagues join by Email only. No sentence here points to another way in, whatever tenants of this company may use. */
const OTHER_WAY = false;

type Description = Awaited<ReturnType<typeof actionDescribeTeamJoin>>;

export function TeamJoin({ shown, brandV2 }: { shown: string; brandV2?: boolean }) {
  const t = useT();
  const [token, setToken] = useState("");
  const [description, setDescription] = useState<Description | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [consentError, setConsentError] = useState(false);
  // PLT-81-AC10: a colleague with a new account gets a code by mail first. The form stays in the page, so what was typed stays.
  const copy = joinEmailCopy(useLocale()), signIn = inviteAcceptCopy(useLocale()).signin;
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
  const failed = error ? <div className="alert bad" role="alert">{errorText(t, error)}</div> : null;

  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2} />
      <div className="card pad">
        <h1>{t("i_team_join_title")}</h1>
        {account ? (
          <>
            <div className="alert info" data-testid="team-account-mismatch">{t("i_team_invite_account")}</div>
            <form action="/api/auth/sign-out?next=/join" method="post">
              <button className="btn pri block" type="submit">{t("i_portal_sign_out_continue")}</button>
            </form>
          </>
        ) : unavailable ? (
          <div className="alert bad" data-testid="invite-state">{t("i_team_invite_unavailable")}</div>
        ) : description?.ok ? (<>
          <p>{description.inviter} · {description.firm} · {t(roleKeys[description.role])}</p>
          {wrongEmail ? <>
            <p data-testid="join-wrong-email">{copy.wrongEmail.replaceAll("{company}", firm)}</p>
            <button className="btn ghost block" type="button" autoFocus onClick={() => setWrongEmail(false)} data-testid="join-back">{copy.back}</button>
          </> : step === "code" ? <form data-testid="team-join-code" onSubmit={(event) => {
            event.preventDefault();
            void submit("join", event.currentTarget);
          }}>
            <JoinCodeCard look={LOOK} copy={copy} answer={answer!} identity={null} code={code} onCode={setCode}
              passwords={askPassword ? <PasswordFields testId="join-password" /> : null}
              error={error ? errorText(t, error) : answer!.error === "hour" || answer!.error === "day" ? "" : problem}
              limit={answer!.blocked ? joinErrorText(answer!.blocked, copy, t, OTHER_WAY) : ""}
              busy={busy} working={t("i_portal_working")} focus={!resumed} onResend={() => void submit("resend")}
              out={{ label: copy.notMine, onClick: () => setWrongEmail(true) }} />
          </form> : step === "exists" ? <form data-testid="team-join-exists" onSubmit={(event) => {
            event.preventDefault();
            void submit("signin", event.currentTarget);
          }}>
            <h2>{copy.hasAccount}</h2>
            <p>{copy.existsHelp}</p>
            {failed}
            <div className="fg">
              <label className="f">{t("i_invite_email")}</label>
              <input className="inp" name="email" type="email" value={description.email} readOnly autoComplete="username" />
            </div>
            <div className="fg">
              <label className="f" htmlFor="join-old-password">{t("i_password")}</label>
              <input className="inp" id="join-old-password" name="password" type="password" required autoFocus autoComplete="current-password" data-testid="join-old-password" />
            </div>
            <button className="btn pri block" type="submit" disabled={busy} aria-busy={busy || undefined} data-testid="join-signin">{busy ? t("i_portal_working") : signIn}</button>
            <a className="btn ghost block" href="/forgot">{t("i_forgot")}</a>
          </form> : step === "line" ? <div data-testid="team-join-line">
            <h2>{copy.hasAccount}</h2>
            <p role="status">{lineAccountText(copy, firm, OTHER_WAY)}</p>
          </div> : step === "company" || step === "portal_account" ? <p role="status" data-testid="join-cannot">{(step === "company" ? copy.cannotJoin : copy.portalAccount + copy.wrongEmail).replaceAll("{company}", () => firm)}</p> : null}
          <form ref={formRef} key={token} hidden={wrongEmail || step !== "form"} data-testid="team-join-form" onInvalidCapture={() => {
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
            <div className="fg">
              <label className="f">{t("i_invite_email")}</label>
              <input className="inp" type="email" value={description.email} readOnly autoComplete="off" />
              <div className="hint">{copy.will}</div>
              <button className="btn ghost sm" type="button" onClick={() => setWrongEmail(true)} data-testid="join-not-mine">{copy.notMine}</button>
            </div>
            {failed ?? (problem ? <div className="alert bad" role="alert">{problem}</div> : null)}
            <div className="fg">
              <label className="f">{t("i_name")}</label>
              <input className="inp" name="name" required autoComplete="name" defaultValue={resumed?.name || description.name} data-testid="accept-name" />
            </div>
            <PasswordFields />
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
            />
            <button data-testid="accept-submit" className="btn pri block" type="submit" disabled={busy || left > 0} aria-busy={busy || undefined}>
              {busy ? t("i_portal_working") : left > 0 ? copy.waiting.replace("{n}", String(left)) : copy.send}
            </button>
          </form>
        </>
        ) : <p role="status">{t("i_portal_working")}</p>}
      </div>
    </div>
  );
}
