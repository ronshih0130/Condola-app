"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import type { actionCountUnreported } from "../../../server/unreported-items-action";

/** MGT-200-AC8: 「計入 {月} 月的報表」 asks once, then saves. */
export function CountUnreported({ item, label, text, cancel, stale, failed, action }: {
  item: { kind: string; id: string; month: string }; label: string; text: string; cancel: string; stale: string; failed: string; action: typeof actionCountUnreported;
}) {
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null), alert = useRef<HTMLParagraphElement>(null);
  const sent = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);

  function close() {
    if (sent.current) return;
    dialog.current?.close();
    setError("");
    trigger.current?.focus();
  }
  async function save() {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setError("");
    const result = await action(item).catch(() => "failed" as const);
    if (result === "saved") {
      window.location.reload();
      return;
    }
    sent.current = false;
    setBusy(false);
    // A second Escape closes a dialog whatever the page says; the answer must still be read.
    if (!dialog.current?.open) dialog.current?.showModal();
    setError(result === "stale" ? stale : failed);
  }

  return <>
    <button type="button" ref={trigger} className="btn" aria-haspopup="dialog" data-testid="unreported-count" onClick={() => dialog.current?.showModal()}>{label}</button>
    <dialog ref={dialog} className="v3-esign-dialog" style={{ textAlign: "start" }} aria-labelledby={id} aria-describedby={`${id}-text`} data-testid="unreported-dialog"
      onCancel={event => { event.preventDefault(); close(); }}>
      <h2 id={id}>{label}</h2>
      <p id={`${id}-text`}>{text}</p>
      {error && <p ref={alert} role="alert" tabIndex={-1}>{error}</p>}
      <div className="v3-esign-actions">
        <button type="button" className="btn txt" disabled={busy} onClick={close}>{cancel}</button>
        <button type="button" className="btn pri" data-testid="unreported-confirm" disabled={busy} aria-busy={busy || undefined} onClick={save}>{label}</button>
      </div>
    </dialog>
  </>;
}
