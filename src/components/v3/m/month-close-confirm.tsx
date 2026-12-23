"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { claimFormSubmit, releaseFormSubmit } from "../../submit-once";

/**
 * MGT-203-AC3: a closed month can't be opened again, so 「完成 {月} 月月結」 only opens this dialog. 「完成月結」 inside it is
 * the form's one submit button and stays off while the dialog is closed, so Enter in the note can't skip the question.
 * It posts the same fields to the same action, which checks everything again on the server.
 */
export function MonthCloseConfirm({ label, disabled, title, text, confirm, cancel, tickFirst }: {
  tickFirst: string; label: string; disabled: boolean; title: string; text: string; confirm: string; cancel: string;
}) {
  const { pending } = useFormStatus();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const sent = useRef(false);
  const wasPending = useRef(false);
  const [open, setOpen] = useState(false);
  const [untold, setUntold] = useState(false);
  const id = useId();
  useEffect(() => {
    // The save was refused: the page shows why, so the dialog leaves and the button can be used again.
    if (wasPending.current && !pending) {
      releaseFormSubmit(sent);
      dialog.current?.close();
    }
    wasPending.current = pending;
  }, [pending]);
  return <>
    <button type="button" ref={trigger} data-testid="close-month-submit" aria-haspopup="dialog" className="btn pri" disabled={disabled}
      aria-describedby={untold ? `${id}-tick` : undefined} onClick={event => {
        // MGT-182: the box about reports nobody could read. The server refuses without it too.
        const box = event.currentTarget.form?.querySelector<HTMLInputElement>("input[name=unreadReports]");
        setUntold(box ? !box.checked : false);
        if (box && !box.checked) { box.focus(); return; }
        dialog.current?.showModal(); setOpen(true);
      }}>{label}</button>
    {untold && <p role="alert" className="close-tick-first" id={`${id}-tick`}>{tickFirst}</p>}
    <dialog ref={dialog} className="v3-esign-dialog" aria-labelledby={id} aria-describedby={`${id}-text`} data-testid="close-month-dialog"
      onCancel={event => { if (sent.current) event.preventDefault(); }}
      onClose={() => { setOpen(false); trigger.current?.focus(); }}>
      <h2 id={id}>{title}</h2>
      <p id={`${id}-text`}>{text}</p>
      <div className="v3-esign-actions">
        <button type="button" className="btn txt" disabled={pending} onClick={() => { if (!sent.current) dialog.current?.close(); }}>{cancel}</button>
        <button type="submit" className="btn pri" data-testid="close-month-confirm" disabled={!open || pending} aria-busy={pending || undefined}
          onClick={event => { if (!claimFormSubmit(sent)) event.preventDefault(); }}>{confirm}</button>
      </div>
    </dialog>
  </>;
}
