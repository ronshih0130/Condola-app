"use client";

import React, { useEffect, useRef, useState } from "react";
import { makeT } from "../../../i18n";
import { plt77 as copy } from "../../../i18n/lanes/brand-v3-plt77";
import { renewalV3Copy } from "../../../i18n/lanes/brand-v3-renewal";
import type { actionCancelJoin } from "../../../server/join-cancel-action";
import type { CancelJoinOffer } from "../../../server/join-card";

/** PLT-77-AC2/AC8: 「取消這次加入」 and its confirm dialog. */
export function CancelJoin({ contactId, name, offer, idempotencyKey, action }: {
  contactId: string; name: string; offer: CancelJoinOffer; idempotencyKey: string; action: typeof actionCancelJoin;
}) {
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null), alert = useRef<HTMLParagraphElement>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);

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
    const result = await action({ contactId, reason, idempotencyKey, version: offer.version }).catch(() => "failed");
    if (result === "saved") {
      window.location.reload();
      return;
    }
    submitting.current = false;
    setBusy(false);
    setError(result === "stale" ? copy.stale : renewalV3Copy("zh-TW").saveFailed);
  }

  return <>
    <button type="button" ref={trigger} className="v3-invite-text" aria-haspopup="dialog" data-testid="join-cancel"
      onClick={() => dialog.current?.showModal()}>{copy.action}</button>
    <dialog ref={dialog} className="v3-invite-dialog" aria-label={copy.title(name)} data-testid="join-cancel-dialog"
      onCancel={event => { event.preventDefault(); close(); }}>
      <form onSubmit={submit} aria-busy={busy}>
        <h2>{copy.title(name)}</h2>
        <p>{copy.access(name, offer.company)}</p>
        {offer.both && <p>{copy.both(name)}</p>}
        {offer.closes && <p>{copy.left}</p>}
        {offer.signing && <p>{copy.signing}</p>}
        {offer.signed && <p>{copy.signed}</p>}
        <p>{copy.silent}</p>
        <label className="v3-join-reason">{copy.reason}
          <textarea required maxLength={2000} rows={3} disabled={busy} value={reason} aria-describedby={`join-reason-${contactId}`}
            onChange={event => setReason(event.target.value)} />
        </label>
        <p className="v3-invite-note" id={`join-reason-${contactId}`}>{copy.reasonHelp}</p>
        {error && <p role="alert" ref={alert} tabIndex={-1}>{error}</p>}
        <div className="v3-invite-dialog-actions">
          <button type="button" className="v3-invite-text" disabled={busy} onClick={close}>{copy.back}</button>
          <button type="submit" className="btn pri" disabled={busy || !reason.trim()}>{copy.action}</button>
        </div>
      </form>
    </dialog>
  </>;
}

/**
 * PLT-77-AC4: the 「邀請」 card after a cancelled join. The existing invitation card opens below it and stays mounted
 * when its invitation goes out, so the copied link survives the refresh. Without that card there is nothing to press.
 */
export function JoinInviteArea({ kind, live, closed, edit, records, children }: {
  kind: "tenant" | "owner";
  /** An invitation is out, here or elsewhere: its own card says so. */
  live: boolean;
  closed: boolean; edit?: React.ReactNode; records: React.ReactNode; children?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return <>
    {live ? records : <section id={kind === "tenant" && !(open && children) ? "tenant-invite" : undefined} className="v3-invite" data-testid="join-invite">
      <h2>{copy.invite}</h2>
      <dl className="v3-invite-kv"><div><dt>{copy.status}</dt><dd>{copy.notJoined}</dd></div></dl>
      {closed ? <p data-testid="join-invite-closed">{copy.closed}</p> : (children || edit) && <div className="v3-invite-actions">
        {children && <button type="button" className="btn pri" aria-expanded={open} data-testid="join-invite-again"
          onClick={() => setOpen(!open)}>{makeT("zh-TW")(kind === "tenant" ? "es_TEN_action" : "i_dash_step3")}</button>}
        {edit}
      </div>}
      {records}
    </section>}
    {(live || (open && !closed)) && children}
  </>;
}
