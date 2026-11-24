"use client";
import React, { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { signerCopy3 as c } from "../i18n/lanes/brand-v3-signer";
import { esignCopy } from "../server/esign/copy";
import { canResend3, resendSeconds3, signerState3, signingDate3, type SignerView3 } from "../lib/esign-signer-v3";
import type { Stroke } from "../server/esign/rules";
import EsignSignatureCanvas from "./esign-signature-canvas";
import { EsignReview } from "./esign-review";

type Result = { ok: true; leaseId: string } | { ok: false; error: string };
export type SignerActions3 = {
  step: (form: FormData) => Promise<Result>;
  sign: (input: { caseId: string; versionId: string; digest: string; strokes: readonly Stroke[] }) => Promise<Result>;
};

/** R14-SIGN-T: same four steps for TEN-60 and OWN-37. No client-provided identity/role or step override. */
export function SignerV3({ view, party, actions }: { view: SignerView3; party: "t" | "o"; actions: SignerActions3 }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false), [refreshing, startRefresh] = useTransition();
  const lock = useRef(false);
  const [error, setError] = useState("");
  const [seconds, setSeconds] = useState(view.secondsUntilResend);
  const state = signerState3(view), pending = busy || refreshing;
  useEffect(() => {
    setSeconds(view.secondsUntilResend);
    const timer = setInterval(() => setSeconds(resendSeconds3(view, Date.now())), 1000);
    return () => clearInterval(timer);
  }, [view]);
  const date = signingDate3(view.signBy, view.timezone), home = `/${party}`;
  const url = `/api/esign/${view.caseId}/${view.versionId}`;
  const step = state === "consent" ? 1 : ["identity", "document", "method-unavailable"].includes(state) ? 2 : state === "review" ? 3 : state === "signature" ? 4 : null;
  const title = state === "consent" ? c.invite(view.company) : step === 2 ? c.identity : step === 3 ? c.review : step === 4 ? c.signature
    : state === "done" ? c.done : state === "complete" ? c.allDone : state === "expired" ? c.expired(date) : c.title;

  async function send(command: string, form?: FormData) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    const data = form ?? new FormData();
    data.set("caseId", view.caseId); data.set("versionId", view.versionId); data.set("step", command);
    try {
      const result = await actions.step(data);
      if (!result.ok) { setError(command === "confirm" ? esignCopy["zh-TW"]["ES-03"].error : esignCopy["zh-TW"]["ES-07"].error); return; }
      if (command === "consent") {
        // First issuance is part of this explicit user gesture, never a render/effect side effect.
        // Pending invitees do not have methods until lazy binding: refresh first in that case.
        if (view.identityMethods.includes("email")) {
          data.set("step", "email");
          const issued = await actions.step(data);
          if (!issued.ok) setError(esignCopy["zh-TW"]["ES-03"].unavailable);
        }
      }
      if (command === "email") setSeconds(60);
    } catch {
      setError(command === "email" || command === "consent" ? esignCopy["zh-TW"]["ES-03"].unavailable : esignCopy["zh-TW"]["ES-07"].error);
    } finally {
      startRefresh(() => router.refresh());
      lock.current = false; setBusy(false);
    }
  }
  return <section className="signer-v3" data-testid="signer-v3" data-state={state}>
    {state === "voided" ? null : <h1>{title}</h1>}
    <div className="card pad signer-v3-card" aria-busy={pending}>
      {step ? <p className="signer-v3-step">{c.step(step)}</p> : null}
      <fieldset disabled={pending} className="signer-v3-controls">
        {state === "consent" ? <><p>{c.consent(view.company, date)}</p>
          <button className="btn pri block" type="button" onClick={() => send("consent")}>{c.agree}</button>
          <button className="btn txt block" type="button" onClick={() => send("object")}>{c.object}</button></> : null}
        {state === "identity" ? <>
          {view.challenge && view.maskedEmail ? <p>{c.sent(view.maskedEmail, Math.round((Date.parse(view.challenge.expiresAt) - Date.parse(view.challenge.issuedAt)) / 60000))}</p> : null}
          <form action={(form) => send("confirm", form)}>
            <label className="signer-v3-label">{c.code}<input className="inp" name="response" autoComplete="one-time-code" required maxLength={128} disabled={!view.challenge} /></label>
            <button className="btn pri block" type="submit" disabled={!view.challenge}>{c.confirm}</button>
          </form>
          {view.identityFailed ? <p role="alert">{esignCopy["zh-TW"]["ES-03"].error}</p> : null}
          {view.resendsLeftToday === 0 ? <p role="status">{c.limit(view.company)}</p> :
            <button className="btn txt block" type="button" disabled={!canResend3(view, seconds, pending)} onClick={() => send("email")}>{seconds > 0 ? c.cooldown(seconds) : c.resend}</button>}
        </> : null}
        {state === "document" ? <p>{c.document(view.company)}</p> : null}
        {state === "review" ? <>
          <EsignReview caseId={view.caseId} versionId={view.versionId} pages={view.pages} locale="zh-TW"
            presentation={{ label: c.review, read: c.pages(view.pages), next: c.next, buttonClassName: "btn pri block" }} onReview={(form) => send("review", form)} />
          <a className="btn txt" href={url} target="_blank" rel="noreferrer">{c.pdf}</a>
        </> : null}
        {state === "signature" ? <EsignSignatureCanvas disabled={pending} presentation={{ help: c.draw, instructions: c.immutable, clear: c.clear, submit: c.sign, submitting: c.sign,
          clearClassName: "btn txt", submitClassName: "btn pri block" }} onSubmit={async ({ strokes }) => {
          const result = await actions.sign({ caseId: view.caseId, versionId: view.versionId, digest: view.digest, strokes });
          if (!result.ok) throw new Error("Signing refused");
          startRefresh(() => router.refresh());
        }} /> : null}
      </fieldset>
      {state === "halted" ? <p role="status">{c.halted}</p> : null}
      {state === "done" ? <p>{c.waiting}</p> : null}
      {state === "complete" ? <a className="btn txt" href={url + "?final=1"} download>{c.download}</a> : null}
      {/* No approved LINE-unavailable or signer-voided explanatory copy: omit methods/actions, report needs-copy. */}
      {["document", "method-unavailable", "voided", "expired", "halted", "done", "complete"].includes(state) ? <a className="btn sec block" href={home}>{c.home}</a> : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  </section>;
}

export function SigningTaskV3({ view, party }: { view: SignerView3; party: "t" | "o" }) {
  const href = party === "t" ? "/t/lease" : `/o/leases/${view.leaseId}/esign`;
  return <section className="card pad signer-v3-card" data-testid="signer-v3-task"><h2>{c.title}</h2>
    <p>{view.place}・{c.deadline} {signingDate3(view.signBy, view.timezone)}</p>
    <a className="btn txt" href={href}>{c.entry}</a>
  </section>;
}
