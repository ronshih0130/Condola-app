"use client";

import React, { useEffect, useRef, useState } from "react";
import { esignCopy } from "../../../../i18n/lanes/brand-v3-esign";
import { claimFormSubmit, releaseFormSubmit, revealFormAlert } from "../../../submit-once";

export type VoidEditOffer = {
  signing: string; invited: boolean; idempotencyKey: string;
  savedProrate: boolean | null; depositMinor: string; rentFrequency: "monthly" | "quarterly" | "yearly";
};

/** What the dialog says when it isn't about a signing (MGT-201). */
export type ConfirmText = { title: string; after: string[]; reason: string; confirm: string };

export function VoidEditDialog({ invited, changes, text, onClose, onConfirm }: {
  changes?: { label: string; before: string; after: string }[]; text?: ConfirmText;
  invited: boolean; onClose: () => void; onConfirm: (reason: string) => Promise<string>;
}) {
  const copy = esignCopy("zh-TW");
  const { title, after, reason: reasonLabel, confirm } = text
    ?? { title: copy.voidEdit, after: invited ? [copy.voidEditInvitation] : [], reason: copy.reason, confirm: copy.voidEdit };
  const dialog = useRef<HTMLDialogElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const guard = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reason, setReason] = useState("");
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    if (error && !busy && alert.current) revealFormAlert(alert.current);
  }, [busy, error]);

  function close() {
    if (guard.current) return;
    dialog.current?.close();
    onClose();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!reason.trim() || !claimFormSubmit(guard)) return;
    setBusy(true);
    setError("");
    const failure = await onConfirm(reason).catch(() => copy.saveFailure);
    if (!failure) return;
    releaseFormSubmit(guard);
    setBusy(false);
    setError(failure);
  }

  return <dialog ref={dialog} className="v3-esign-dialog" aria-label={title}
    style={{ maxHeight: "85dvh", overflowY: "auto" }}
    onCancel={event => { event.preventDefault(); close(); }}>
    <form aria-busy={busy} onSubmit={submit}>
      <h2>{title}</h2>
      {!text && <p>{copy.voidEditWarning}</p>}
      {changes?.map(change => <p key={change.label}>
        {change.label} {change.before} <span role="img" aria-label={copy.voidEditTo}>→</span> {change.after}
      </p>)}
      {after.map(line => <p key={line}>{line}</p>)}
      <label className="v3-esign-field">{reasonLabel}
        <textarea required maxLength={2000} disabled={busy} value={reason} onChange={event => setReason(event.target.value)} />
      </label>
      {error && !busy && <p role="alert" className="v3-esign-alert" tabIndex={-1} ref={alert}>{error}</p>}
      <div className="v3-esign-actions">
        <button type="button" className="btn txt" disabled={busy} onClick={close}>{copy.cancel}</button>
        <button type="submit" className="btn pri" disabled={busy || !reason.trim()}>{confirm}</button>
      </div>
    </form>
  </dialog>;
}
