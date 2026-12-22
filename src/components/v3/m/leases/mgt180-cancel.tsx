"use client";

import React, { useEffect, useRef, useState } from "react";
import { mgt190 as copy } from "../../../../i18n/lanes/brand-v3-mgt190";
import { renewalV3Copy } from "../../../../i18n/lanes/brand-v3-renewal";
import type { CancelOffer } from "../../../../server/mgt190";
import type { actionCancelLease } from "../../../../server/mgt190-action";

type Props = { leaseId: string; room: string; offer: CancelOffer; idempotencyKey: string; action: typeof actionCancelLease };

export function CancelLease({ leaseId, room, offer, idempotencyKey, action }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (error) {
      alert.current?.focus();
      alert.current?.scrollIntoView({ block: "nearest" });
    }
  }, [error]);

  function close() {
    if (submitting.current) return;
    dialog.current?.close();
    setReason("");
    setError("");
    trigger.current?.focus();
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting.current || !reason.trim()) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    const result = await action({ leaseId, reason, idempotencyKey, version: offer.version }).catch(() => "failed");
    if (result === "saved") {
      window.location.replace("/m/leases/" + encodeURIComponent(leaseId));
      return;
    }
    submitting.current = false;
    setBusy(false);
    setError(result === "stale" ? copy.stale : renewalV3Copy("zh-TW").saveFailed);
  }

  return <>
    <button type="button" ref={trigger} className="btn txt" style={{ minHeight: 44 }} aria-haspopup="dialog"
      onClick={() => dialog.current?.showModal()}>{copy.action}</button>
    <dialog ref={dialog} className="v3-esign-dialog" aria-label={copy.title} style={{ maxHeight: "85dvh", overflowY: "auto" }}
      onCancel={event => { event.preventDefault(); close(); }}>
      <form onSubmit={submit} aria-busy={busy}>
        <h2>{copy.title}</h2>
        <p>{copy.warning(room)}</p>
        {offer.open && <p>{copy.signing}</p>}
        {offer.invited && <p>{copy.invitation}</p>}
        <label className="v3-esign-field">{copy.reason}
          <textarea required maxLength={2000} disabled={busy} value={reason} onChange={event => setReason(event.target.value)} />
        </label>
        {error && <p className="v3-esign-alert" role="alert" ref={alert} tabIndex={-1}>{error}</p>}
        <div className="v3-esign-actions">
          <button type="button" className="btn txt" disabled={busy} onClick={close}>{copy.back}</button>
          <button type="submit" className="btn pri" disabled={busy || !reason.trim()}>{copy.action}</button>
        </div>
      </form>
    </dialog>
  </>;
}
