"use client";
import React, { createContext, useContext, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { makeT, type Locale } from "../i18n";
import { signedHomeCopy3, signerCopy3 as c } from "../i18n/lanes/brand-v3-signer";
import { esignCopy } from "../i18n/lanes/brand-v3-esign";
import { tooOldText } from "../i18n/lanes/esign";
import { canResend3, resendSeconds3, signerState3, signerCanAct3, signerHasFrame3, signingDate3, type SignerState3, type SignerView3 } from "../lib/esign-signer-v3";
import type { Stroke } from "../server/esign/rules";
import EsignSignatureCanvas from "./esign-signature-canvas";
import { EsignReview } from "./esign-review";

const t = makeT("zh-TW");

type Result = Awaited<ReturnType<typeof import("../server/esign/actions-v3").actionEsignSend3>>;
export type SignerActions3 = {
  email: (form: FormData) => Promise<Result>;
  step: (form: FormData) => Promise<Result>;
  sign: (input: { caseId: string; versionId: string; digest: string; strokes: readonly Stroke[] }) => Promise<Result>;
};

const HoldPage3 = createContext<(hold: boolean) => void>(() => {});

/**
 * TEN-60-AC3 and OWN-39-AC3: keeps the signing card on the screen after the last step, with 「你已完成簽署。」. The role cookie that the
 * middleware writes on /t and /o makes Next send the page back with the answer of every action, and the page of a signed lease has no
 * signing card. The page that was there when the tenant or owner signed stays until they go on: another page, or a link to this one.
 */
export function SignerPage3({ children }: { children: React.ReactNode }) {
  const [held, setHeld] = useState<{ page: React.ReactNode } | null>(null);
  useEffect(() => {
    if (!held) return;
    const goOn = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (link && link.origin === window.location.origin && link.pathname === window.location.pathname) setHeld(null);
    };
    document.addEventListener("click", goOn);
    return () => document.removeEventListener("click", goOn);
  }, [held]);
  return <HoldPage3.Provider value={hold => setHeld(hold ? { page: children } : null)}>{held ? held.page : children}</HoldPage3.Provider>;
}

/** What another drawing of the signing gets: the same step, sentences and actions, and the reader and the pad themselves. */
export type SignerDrawing = {
  view: SignerView3; party: "t" | "o" | "m"; state: SignerState3; step: number | null; title: string; heading: React.RefObject<HTMLHeadingElement | null>; alert: React.RefObject<HTMLParagraphElement | null>;
  pending: boolean; consenting: boolean; home: string; url: string; hasCode: boolean; emailPaused: boolean; outcome: "sent" | "failed" | "unknown" | "paused" | null; seconds: number; canSend: boolean;
  error: string; shownError: string; send: (command: string, form?: FormData) => void; review: React.ReactNode; canvas: React.ReactNode;
};
/** R14-SIGN-T: same four steps for TEN-60, OWN-37 and the company signer in the staff app (MGT-158-AC6). No client-provided identity/role or step override. */
export function SignerV3({ view, party, actions, paper = false, draw }: { view: SignerView3; party: "t" | "o" | "m"; actions: SignerActions3;
  /** The company can still take a paper contract instead, once it has cancelled this signing. */ paper?: boolean; draw?: (view: SignerDrawing) => React.ReactNode }) {
  const router = useRouter(), holdPage = useContext(HoldPage3);
  const [busy, setBusy] = useState(false), [refreshing, startRefresh] = useTransition();
  const lock = useRef(false);
  const [running, setRunning] = useState("");
  const heading = useRef<HTMLHeadingElement>(null), alert = useRef<HTMLParagraphElement>(null);
  const [resentChallenge, setResentChallenge] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [seconds, setSeconds] = useState(view.secondsUntilResend);
  const [completion, setCompletion] = useState<"done" | "complete" | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [emailAttempt, setEmailAttempt] = useState<{ outcome: "sent" | "failed" | "unknown" | "paused"; at: number } | null>(null);
  const state = completion ?? signerState3(view), pending = busy || refreshing;
  // The first step saves the consent and sends the code, so the pressed button itself says that it is working.
  const consenting = pending && running === "consent";
  const previousState = useRef(state);
  const previousError = useRef("");
  const emailPaused = !view.identityAvailable.email || emailAttempt?.outcome === "paused";
  const hasCode = !!view.challenge || emailAttempt?.outcome === "sent" || emailAttempt?.outcome === "unknown";
  useEffect(() => {
    const remaining = () => Math.max(resendSeconds3(view, Date.now()),
      emailAttempt && ["sent", "unknown"].includes(emailAttempt.outcome) ? Math.max(0, Math.ceil((emailAttempt.at + 60_000 - Date.now()) / 1000)) : 0);
    setSeconds(remaining());
    const timer = setInterval(() => setSeconds(remaining()), 1000);
    return () => clearInterval(timer);
  }, [view, emailAttempt]);
  const identityFailure = view.identityFailed && resentChallenge !== view.challenge?.issuedAt;
  useEffect(() => {
    if (previousState.current !== state) heading.current?.focus();
    previousState.current = state;
  }, [state]);
  const shownError = error || (identityFailure ? c.codeError : "");
  const errorMounted = useRef(false);
  useEffect(() => {
    if (errorMounted.current && shownError && shownError !== previousError.current) alert.current?.focus();
    previousError.current = shownError;
    errorMounted.current = true;
  }, [shownError]);
  const date = signingDate3(view.signBy, view.timezone), home = `/${party}`;
  const url = `/api/esign/${view.caseId}/${view.versionId}`;
  const step = state === "consent" ? 1 : ["identity", "method-unavailable", "document"].includes(state) ? 2 : state === "review" ? 3 : state === "signature" ? 4 : null;
  const title = state === "done" || (state === "photos" && view.status === "completed") ? c.done : state === "complete" ? c.allDone
    : state === "consent" ? c.invite(view.company) : step === 2 ? c.identity : step === 3 ? c.review : step === 4 ? c.signature : c.signing;

  async function issue(data: FormData) {
    data.set("step", "email");
    const at = Date.now();
    let outcome: "sent" | "failed" | "unknown" | "paused", limited = false;
    try {
      const result = await actions.email(data);
      if (!result.ok && result.error === "errors.idDocRequired") return;
      limited = !result.ok && result.reason === "mail_limit";
      outcome = result.ok ? (result.emailOutcome ?? "sent") :
        result.emailOutcome === "paused" || result.error === "esign.email.paused" ? "paused" : result.emailOutcome === "unknown" || result.error === "esign.email.unknown" ? "unknown" : "failed";
    } catch { outcome = "unknown"; }
    setEmailAttempt({ outcome, at });
    if (outcome === "failed") { setError(limited ? esignCopy().mailLimitFailure : c.sendFailed); setSeconds(0); }
    if (outcome === "sent" || outcome === "unknown") {
      setSeconds(60); setResentChallenge(view.challenge?.issuedAt ?? null);
    }
  }
  async function send(command: string, form?: FormData) {
    if (lock.current) return;
    lock.current = true; setRunning(command); setBusy(true); setError("");
    const data = form ?? new FormData();
    data.set("caseId", view.caseId); data.set("versionId", view.versionId); data.set("step", command);
    try {
      if (command === "email") { await issue(data); return; }
      const result = await actions.step(data);
      if (!result.ok && result.error === "errors.idDocRequired") return;
      if (!result.ok) { setError(command === "confirm" ? c.codeError : c.saveFailed); return; }
      // Explicit consent gesture may issue the first code; opening/rendering never does.
      if (command === "consent" && view.identityMethods.includes("email") && view.identityAvailable.email) await issue(data);
    } catch { setError(c.saveFailed); }
    finally {
      startRefresh(() => router.refresh());
      lock.current = false; setBusy(false);
    }
  }
  const review = state === "review" && view.pages !== null ? <EsignReview caseId={view.caseId} versionId={view.versionId} pages={view.pages} locale="zh-TW"
    tooOld={tooOldText("zh-TW", party === "m" ? null : view.company, paper)}
    presentation={{ label: c.review, read: c.pages(view.pages), next: c.next, buttonClassName: draw ? "b4-btn pri wide" : "btn pri block", toolClassName: draw ? "b4-btn" : "btn sec", below: Boolean(draw),
      page: c.page, loadError: c.readFailed, retry: c.retry, download: <a className={draw ? "b4-lk" : "btn sec"} href={url} target="_blank" rel="noreferrer" style={{ marginBlock: 0 }}>{c.pdf}</a> }} onReview={(form) => send("review", form)} /> : null;
  const canvas = state === "signature" ? <EsignSignatureCanvas disabled={pending} presentation={{ help: c.draw, instructions: c.immutable, clear: c.clear, submit: c.sign, submitting: c.sign,
    label: c.signature, error: c.saveFailed, submitError: c.saveFailed, clearClassName: draw ? "b4-lk" : "btn txt", submitClassName: draw ? "b4-btn pri wide" : "btn pri block" }} onSubmit={async ({ strokes }) => {
    holdPage(true);
    const result = await actions.sign({ caseId: view.caseId, versionId: view.versionId, digest: view.digest, strokes })
      .catch((failure: unknown) => { holdPage(false); throw failure; });
    if (!result.ok) {
      holdPage(false);
      if (result.cancelled) { setCancelled(true); return; }
      // Refused, perhaps because another tab signed or the company voided it: read the state again.
      startRefresh(() => router.refresh());
      if (result.error === "errors.idDocRequired") return;
      throw new Error("Signing refused");
    }
    setCompletion(result.completion ?? "done");
  }} /> : null;
  if (draw && (cancelled || completion || signerHasFrame3(view))) return draw({ view, party, state: cancelled ? "voided" : state, step, title, heading, alert, pending, consenting, home, url, hasCode, emailPaused,
    outcome: emailAttempt?.outcome ?? null, seconds, canSend: canResend3(view, seconds, pending), error, shownError, send: (command, form) => void send(command, form), review, canvas });
  if (cancelled) return <section role="status" className="card pad"><p>{c.voided(view.company)}</p>{party === "m" ? <a className="btn sec block" href={home}>{c.home}</a> : null}</section>;
  if (!completion && !signerHasFrame3(view)) return null;
  return <section className="signer-v3" data-testid="signer-v3" data-state={state}>
    <h1 ref={heading} tabIndex={-1}>{title}</h1>
    <div className="card pad signer-v3-card" aria-busy={pending}>
      {step ? <p className="signer-v3-step">{c.step(step)}</p> : null}
      <fieldset disabled={pending} className="signer-v3-controls">
        {state === "photos" ? <>
          <p>{c.photos}</p>
          <a className="btn pri block" href="/t/id">{t("idv_start")}</a>
          {view.status === "pending_consent" ? <button className="btn txt block" type="button" onClick={() => send("object")}>{c.object}</button> : null}
        </> : null}
        {state === "wait-for-id" ? <p role="status">{t("idv_sign_wait")}</p> : null}
        {state === "consent" ? <><p>{c.consent(view.company, date)}</p>
          <button className="btn pri block" type="button" aria-busy={consenting || undefined} onClick={() => send("consent")}>{consenting ? t("i_portal_working") : c.agree}</button>
          <button className="btn txt block" type="button" onClick={() => send("object")}>{c.object}</button></> : null}
        {state === "identity" && !emailPaused ? <>
          {emailAttempt?.outcome === "unknown" ? <p>{c.sendUnknown(seconds)}</p> :
            view.challenge && view.maskedEmail ? <p>{c.sent(view.maskedEmail, Math.round((Date.parse(view.challenge.expiresAt) - Date.parse(view.challenge.issuedAt)) / 60000))}</p> :
            !hasCode && view.maskedEmail ? <p>{c.willSend(view.maskedEmail)}</p> : null}
          {hasCode ? <form action={(form) => send("confirm", form)}>
            <label className="signer-v3-label">{c.code}<input className="inp" name="response" autoComplete="one-time-code" required maxLength={128} disabled={false} /></label>
            <button className="btn pri block" type="submit">{c.confirm}</button>
          </form> : null}
          {shownError ? <p ref={alert} tabIndex={-1} role="alert">{shownError}</p> : null}
          {view.resendsLeftToday === 0 ? <p role="status">{c.limit(view.company)}</p> :
            <button className={`btn ${hasCode ? "txt" : "pri"} block`} type="button" disabled={!canResend3(view, seconds, pending)} onClick={() => send("email")}>{seconds > 0 ? c.cooldown(seconds) : hasCode ? c.resend : c.send}</button>}
        </> : null}
        {state === "identity" && emailPaused ? <p>{c.paused(view.company)}</p> : null}
        {state === "method-unavailable" ? <p>{c.lineUnavailable(view.company)}</p> : null}
        {/* The approved sentence names the tenant's 「我的租約」; an owner or the company has no such page. */}
        {state === "done" && party === "t" ? <p>{c.waiting}</p> : null}
        {state === "complete" ? <a className="btn pri block" href={`${url}?final=1`} download>{c.download}</a> : null}
        {state === "document" ? <p>{c.document(view.company)}</p> : null}
        {review}
        {canvas}
      </fieldset>
      {(["document", "done", "method-unavailable", "wait-for-id"].includes(state) || (state === "identity" && emailPaused)) ? <a className="btn sec block" href={home}>{c.home}</a> : null}
      {error && state !== "identity" ? <p ref={alert} tabIndex={-1} role="alert">{error}</p> : null}
    </div>
  </section>;
}

export function SigningTaskV3({ view, party, locale = "zh-TW" }: { view: SignerView3; party: "t" | "o"; locale?: Locale }) {
  const state = signerState3(view);
  if (state === "done" && party === "t") {
    return <section className="card pad signer-v3-card" data-testid="signer-v3-signed"><p>{signedHomeCopy3(locale)[view.waitingFor ?? "others"]}</p></section>;
  }
  if (!signerCanAct3(view)) return null;
  const href = party === "t" ? "/t/lease" : `/o/leases/${view.leaseId}/esign`;
  return <section className="card pad signer-v3-card" data-testid="signer-v3-task"><h2>{view.status === "completed" ? c.done : c.title}</h2>
    <p>{view.place}・{party === "o" && view.tenantName ? `租客${view.tenantName}・` : ""}{c.deadline} {signingDate3(view.signBy, view.timezone)}</p>
    {state === "photos" ? <><p>{c.photos}</p><a className="btn txt" href="/t/id">{t("idv_start")}</a></>
      : state === "wait-for-id" ? <p>{t("idv_sign_wait")}</p> : <a className="btn txt" href={href}>{c.entry}</a>}
  </section>;
}
