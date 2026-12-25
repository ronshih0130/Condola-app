"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { claimFormSubmit, releaseFormSubmit } from "@/components/submit-once";
import type { CloseTick } from "@/components/v3/m/month-close-view";

export type CloseEndWords = Record<"submit" | "tickFirst" | "title" | "once" | "text" | "note" | "optional" | "confirm" | "cancel" | "close", string>;

/**
 * MGT-203-AC3 in 4.0: the boxes, the one button, and the panel that asks once. The note is inside the panel, so Enter in it must not send. The
 * panel's button is the form's only submit button and stays off while the panel is closed. It posts the fields 3.0 posts to the same action.
 */
export function MonthCloseEnd({ ticks, enabled, words }: { ticks: CloseTick[]; enabled: boolean; words: CloseEndWords }) {
  const { pending } = useFormStatus();
  const dialog = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null), opener = useRef<HTMLButtonElement>(null), boxes = useRef<HTMLDivElement>(null);
  const sent = useRef(false), wasPending = useRef(false);
  const [open, setOpen] = useState(false), [untold, setUntold] = useState(false);
  const id = useId();
  useEffect(() => {
    // The save was refused: the page shows why, so the panel leaves and the button can be used again.
    if (wasPending.current && !pending) { releaseFormSubmit(sent); dialog.current?.close(); }
    wasPending.current = pending;
  }, [pending]);
  const unticked = () => boxes.current?.querySelector<HTMLInputElement>("input:not(:checked)");
  const show = () => { dialog.current?.showModal(); heading.current?.focus(); };
  const shut = () => { if (!sent.current) dialog.current?.close(); };
  return <>
    {ticks.length ? <div className="b4-form" ref={boxes} onChange={() => { if (!unticked()) setUntold(false); }}>{ticks.map(tick => <label className="b4-ck" key={tick.value}>
      <input type="checkbox" name={tick.name} value={tick.value} data-testid={tick.testId} /><span>{tick.text}</span></label>)}
      {untold ? <p role="alert" className="b4-err" id={`${id}-tick`}>{words.tickFirst}</p> : null}</div> : null}
    <button type="button" ref={opener} className={`b4-btn wide${enabled ? " pri" : ""}`} aria-haspopup="dialog" disabled={!enabled} data-testid="close-month-submit"
      aria-describedby={untold ? `${id}-tick` : undefined} onClick={() => {
        // MGT-182: the boxes about reports nobody could read or make. The server refuses without them too.
        const box = unticked();
        setUntold(Boolean(box));
        if (box) { box.focus(); return; }
        show(); setOpen(true);
      }}>{words.submit}</button>
    <dialog ref={dialog} className="b4-dlg" aria-labelledby={id} aria-describedby={`${id}-text`} data-testid="close-month-dialog"
      onCancel={event => { if (sent.current) event.preventDefault(); }} onClose={() => {
        // A second Esc or Back closes a dialog without asking first. While the save runs it opens again.
        if (sent.current) { show(); return; }
        setOpen(false); opener.current?.focus();
      }}>
      <div className="b4-pn">
        <div className="hd"><h2 id={id} className="b4-h1" ref={heading} tabIndex={-1}>{words.title}</h2>
          <button type="button" className="b4-x" aria-label={words.close} disabled={pending} onClick={shut}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg></button></div>
        <div id={`${id}-text`} className="b4-form"><p className="b4-say">{words.once}</p><p>{words.text}</p></div>
        <label className="b4-f">{words.note}{words.optional}<input className="b4-inp" name="note" autoComplete="off" data-testid="close-note"
          onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} /></label>
        <div className="b4-acts">
          <button type="submit" className="b4-btn pri wide" data-testid="close-month-confirm" disabled={!open || pending} aria-busy={pending || undefined}
            onClick={event => { if (!claimFormSubmit(sent)) event.preventDefault(); }}>{pending ? <i className="b4-spin" aria-hidden="true" /> : null}{words.confirm}</button>
          <button type="button" className="b4-lk" disabled={pending} onClick={shut}>{words.cancel}</button>
        </div>
      </div>
    </dialog>
  </>;
}
