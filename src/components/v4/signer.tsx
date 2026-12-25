"use client";

import { useEffect, useId, useRef, useState } from "react";
import { makeT } from "@/i18n";
import { signerCopy3 as c } from "@/i18n/lanes/brand-v3-signer";
import { signerCopy4 as c4, signingDay4 } from "@/i18n/lanes/brand-v4-signer";
import { SignerV3, type SignerActions3, type SignerDrawing } from "@/components/esign-signer-v3";
import type { SignerView3 } from "@/lib/esign-signer-v3";

const t = makeT("zh-TW");
/** After 不同意 or 返回 another button stands where the first one was. The second press of a double press must not agree or stop: nothing is sent this soon. */
const TOO_SOON = 600;

/** What stopping does, then a second press (DECISIONS 2). The first press only opens this; nothing has been sent. */
function StopSigning({ company, party, pending, error, alert, onBack, onStop }: { company: string; party: SignerDrawing["party"]; pending: boolean; error: string; alert: SignerDrawing["alert"]; onBack: () => void; onStop: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  return <section className="b4-sign-stop" data-testid="signer-v4-stop">
    <h1 ref={title} tabIndex={-1} className="b4-h1">{c4.stopTitle}</h1>
    <p>{c4.stopSay}</p>
    {party === "m" ? null : <p>{c4.stopNext(company)}</p>}
    {error ? <p ref={alert} tabIndex={-1} role="alert" className="b4-err">{error}</p> : null}
    <div className="b4-acts"><button className="b4-btn pri wide" type="button" disabled={pending} onClick={onStop}>{c4.stopGo}</button>
      <button className="b4-lk" type="button" disabled={pending} onClick={onBack}>{c4.stopBack}</button></div>
  </section>;
}

/** Drawings d-sign-*, te-sign-*, ow-sign to ow-draw. The step, its sentences and its actions come from SignerV3. */
function SignerFrame({ view, party, state, step, title, heading, alert, pending, consenting, home, url, hasCode, emailPaused, outcome, seconds, canSend, error, shownError, send, review, canvas }: SignerDrawing) {
  const [stopping, setStopping] = useState(false), wrong = useId(), turned = useRef(-TOO_SOON), stopped = useRef(false);
  const tooSoon = () => performance.now() - turned.current < TOO_SOON;
  const turn = (to: boolean) => { if (tooSoon()) return; turned.current = performance.now(); setStopping(to); };
  const meant = (step: "consent" | "object") => { if (!tooSoon()) send(step); };
  // Back at the step: its heading is read again, as when a step begins.
  useEffect(() => { if (stopped.current && !stopping) heading.current?.focus(); stopped.current = stopping; }, [stopping, heading]);
  const back = { t: null, o: null, m: "/m/leases" }[party];
  const day = signingDay4(view.signBy, view.timezone);
  const object = <button className="b4-lk" type="button" onClick={() => turn(true)}>{c.object}</button>;
  const goHome = <a className="b4-btn wide" href={home}>{c.home}</a>;
  const stops = stopping && (state === "consent" || state === "photos");
  // The tenant's own room already stands at the top of every page of theirs.
  const place = party === "t" || !view.place ? null : <p className="b4-m">{view.place}{view.tenantName ? `，${c4.tenant}${view.tenantName}` : ""}</p>;
  return <div className="b4"><div className="b4-region"><section className="b4-sign" data-testid="signer-v4" data-state={state} aria-busy={pending}>
    {back ? <a className="b4-back" href={back}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{c4.back.m}</a> : null}
    {stops ? <StopSigning company={view.company} party={party} pending={pending} error={error} alert={alert} onBack={() => turn(false)} onStop={() => meant("object")} />
    : state === "voided" ? <><header role="status"><h1 className="b4-h1">{c.voided(view.company)}</h1></header>{goHome}</> : <>
      <header>{step ? <p className="b4-m">{c.step(step)}</p> : null}
        <h1 ref={heading} tabIndex={-1} className="b4-h1">{state === "consent" && party === "m" ? c4.forCompany(view.company) : title}</h1>{state === "consent" && party === "o" ? null : place}</header>
      <fieldset disabled={pending} className="b4-sign-set">
        {state === "photos" ? <><p>{c.photos}</p><div className="b4-acts"><a className="b4-btn pri wide" href="/t/id">{t("idv_start")}</a>{view.status === "pending_consent" ? object : null}</div></> : null}
        {state === "wait-for-id" ? <p role="status">{t("idv_sign_wait")}</p> : null}
        {state === "consent" ? <>
          {party === "o" ? <dl className="b4-facts"><div><dt>{c4.place}</dt><dd>{view.place}</dd></div>{view.tenantName ? <div><dt>{c4.tenant}</dt><dd>{view.tenantName}</dd></div> : null}<div><dt>{c.deadline}</dt><dd>{day}</dd></div></dl> : null}
          <p>{c.consent(view.company, day)}</p>
          <div className="b4-acts"><button className="b4-btn pri wide" type="button" aria-busy={consenting || undefined} onClick={() => meant("consent")}>{consenting ? t("i_portal_working") : c.agree}</button>{object}</div>
        </> : null}
        {state === "identity" && !emailPaused ? <>
          {outcome === "unknown" ? <p>{c.sendUnknown(seconds)}</p> :
            view.challenge && view.maskedEmail ? <p>{c.sent(view.maskedEmail, Math.round((Date.parse(view.challenge.expiresAt) - Date.parse(view.challenge.issuedAt)) / 60000))}</p> :
            !hasCode && view.maskedEmail ? <p>{c.willSend(view.maskedEmail)}</p> : null}
          {hasCode ? <form className="b4-form" action={form => send("confirm", form)}>
            <div className="b4-f"><label htmlFor={`${wrong}-code`}>{c.code}</label>
              <input id={`${wrong}-code`} className="b4-inp" name="response" inputMode="numeric" autoComplete="one-time-code" required maxLength={128} aria-invalid={shownError ? true : undefined} aria-describedby={shownError ? wrong : undefined} />
              {shownError ? <p ref={alert} id={wrong} tabIndex={-1} role="alert" className="b4-err">{shownError}</p> : null}</div>
            <button className="b4-btn pri wide" type="submit">{c.confirm}</button>
          </form> : shownError ? <p ref={alert} tabIndex={-1} role="alert" className="b4-err">{shownError}</p> : null}
          {view.resendsLeftToday === 0 ? <p role="status">{c.limit(view.company)}</p>
            : seconds > 0 ? <p className="b4-m">{c.cooldown(seconds)}</p>
            : <button className={hasCode ? "b4-lk" : "b4-btn pri wide"} type="button" disabled={!canSend} onClick={() => send("email")}>{hasCode ? c.resend : c.send}</button>}
        </> : null}
        {state === "identity" && emailPaused ? <p className="b4-note warn">{c.paused(view.company)}</p> : null}
        {state === "method-unavailable" ? <p className="b4-note warn">{c.lineUnavailable(view.company)}</p> : null}
        {state === "done" && party === "t" ? <p>{c.waiting}</p> : null}
        {state === "complete" ? <a className="b4-btn pri wide" href={`${url}?final=1`} download>{c.download}</a> : null}
        {state === "document" ? <p>{c.document(view.company)}</p> : null}
        {review ? <div className="b4-sign-read">{review}</div> : null}
        {canvas ? <div className="b4-sign-pad">{canvas}</div> : null}
      </fieldset>
      {["document", "done", "method-unavailable", "wait-for-id"].includes(state) || (state === "identity" && emailPaused) ? goHome : null}
      {error && state !== "identity" ? <p ref={alert} tabIndex={-1} role="alert" className="b4-err">{error}</p> : null}
    </>}
  </section></div></div>;
}

const frame = (drawing: SignerDrawing) => <SignerFrame {...drawing} />;

export function SignerV4(props: { view: SignerView3; party: "t" | "o" | "m"; actions: SignerActions3; paper?: boolean }) {
  return <SignerV3 {...props} draw={frame} />;
}
