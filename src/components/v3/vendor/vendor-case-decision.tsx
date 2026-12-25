"use client";

import React, { useId, useRef, useState, type ReactNode } from "react";
import type { Locale } from "../../../i18n";
import { vendorCaseCopy } from "../../../i18n/lanes/brand-v3-vendor-case";
import { createDecisionController } from "./vendor-case-controller";

type Pending = "accepted" | "declined" | null;

/** 「再試一次」 on a page that couldn't be read. */
export function ReloadButton({ label }: { label: string }) {
  return <button type="button" className="v-token-secondary" onClick={() => window.location.reload()}>{label}</button>;
}

/** Shared decision controls: acceptance form only on the accept stage; the same decline button and sheet on both. */
export function CaseDecision(props: { locale: Locale; token: string; stage: string; presetDate: string | null; scheduledOn: string | null;
  /** A sentence right above the buttons (4.0). */ lead?: ReactNode }) {
  const copy = vendorCaseCopy(props.locale);
  const id = useId();
  const sheet = useRef<HTMLDialogElement>(null);
  const acceptForm = useRef<HTMLFormElement>(null);
  const declineForm = useRef<HTMLFormElement>(null);
  const [date, setDate] = useState(props.presetDate ?? "");
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState<Pending>(null);
  const [failed, setFailed] = useState<Pending>(null);
  // One request id per decision kind for this page, so a retry is a replay, never a second write.
  const [controller] = useState(() => createDecisionController({
    fetch: (input, init) => fetch(input, init), reload: () => window.location.reload(),
  }));

  async function decide(decision: "accepted" | "declined") {
    if (controller.busy) return;
    setPending(decision); setFailed(null);
    const outcome = await controller.submit(props.token, decision, { agreedOn: date, reason });
    setPending(null);
    // recorded / conflict reload the page (the stored decision shows); invalid and failed keep every input.
    if (outcome === "invalid" || outcome === "failed") setFailed(decision);
  }
  // 「再試一次」 resubmits the form, so the browser checks (date min, required) run again.
  const retry = (decision: "accepted" | "declined") =>
    (decision === "accepted" ? acceptForm : declineForm).current?.requestSubmit();
  const failure = (decision: "accepted" | "declined") => failed === decision ? <div className="v-case-error" role="alert">
    <p>{copy.saveError}</p>
    <button type="button" className="v-token-secondary" onClick={() => retry(decision)} disabled={pending !== null}>{copy.retry}</button>
  </div> : null;

  const declineButton = <button type="button" className="v-token-secondary v-case-block" aria-haspopup="dialog" disabled={pending !== null}
    onClick={() => sheet.current?.showModal()}>{copy.decline}</button>;

  return <>
    {props.stage === "accept" ? <form ref={acceptForm} className="v-case-form" onSubmit={event => { event.preventDefault(); void decide("accepted"); }}>
      {props.presetDate ? <p className="v-case-help">{copy.duePreset}</p> : null}
      <label className="v-case-field" htmlFor={`${id}-due`}>{copy.dueLabel}</label>
      <input id={`${id}-due`} className="v-case-input" type="date" name="agreedOn" value={date}
        min={props.scheduledOn ?? undefined} required={props.presetDate !== null}
        aria-describedby={`${id}-due-help`} onChange={event => { setDate(event.target.value); setFailed(null); }} />
      <p className="v-case-help" id={`${id}-due-help`}>{copy.dueHelp}</p>
      {props.lead}
      {failure("accepted")}
      <button type="submit" className="v-token-primary v-case-block" disabled={pending !== null} aria-busy={pending === "accepted"}>{copy.accept}</button>
      {declineButton}
    </form> : declineButton}
    <dialog ref={sheet} className="v-token-sheet v-case-sheet" aria-labelledby={`${id}-sheet`}>
      <form ref={declineForm} onSubmit={event => { event.preventDefault(); void decide("declined"); }}>
        <h2 id={`${id}-sheet`}>{copy.declineTitle}</h2>
        <label className="v-case-field" htmlFor={`${id}-reason`}>{copy.declineReason}</label>
        <input id={`${id}-reason`} className="v-case-input" type="text" name="reason" maxLength={500} value={reason}
          onChange={event => { setReason(event.target.value); setFailed(null); }} />
        {failure("declined")}
        <button type="submit" className="v-token-primary v-case-block" disabled={pending !== null} aria-busy={pending === "declined"}>{copy.declineConfirm}</button>
        <button type="button" className="v-case-text v-case-block" onClick={() => sheet.current?.close()}>{copy.cancel}</button>
      </form>
    </dialog>
  </>;
}
