"use client";

import React, { useEffect, useRef, useState } from "react";
import type { Locale } from "../../../../i18n";
import { mgt190, mgt190English } from "../../../../i18n/lanes/brand-v3-mgt190";
import { renewalV3Copy } from "../../../../i18n/lanes/brand-v3-renewal";
import { vendorLineConnectCopy } from "../../../../i18n/lanes/brand-v3-vendor-line-connect";
import { actionCancelVendorLine } from "../../../../server/line/vendor-cancel-action";

/** VEN-33-AC7, picture 11: 「取消 LINE 連結」 and its confirmation. Only an administrator gets it, and the server refuses everyone else too. */
export function CancelVendorLine({ locale, contactId, linkId, name, action = actionCancelVendorLine }: {
  locale: Locale; contactId: string; linkId: string; name: string; action?: typeof actionCancelVendorLine;
}) {
  const copy = vendorLineConnectCopy(locale), title = copy.cancelTitle.replace("{vendor}", () => name);
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null), alert = useRef<HTMLParagraphElement>(null);
  const running = useRef(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);

  function close() {
    if (running.current) return;
    dialog.current?.close();
    setError("");
    trigger.current?.focus();
  }
  async function submit() {
    if (running.current) return;
    running.current = true; setBusy(true); setError("");
    const result = await action({ contactId, linkId }).catch(() => "failed" as const);
    if (result === "saved") { window.location.reload(); return; }
    running.current = false; setBusy(false);
    setError(result === "stale" ? renewalV3Copy(locale).stale : renewalV3Copy(locale).saveFailed);
  }

  return <>
    <button type="button" ref={trigger} className="v3-invite-text" aria-haspopup="dialog" data-testid="vendor-line-cancel"
      onClick={() => dialog.current?.showModal()}>{copy.cancel}</button>
    <dialog ref={dialog} className="v3-invite-dialog" aria-label={title} aria-busy={busy} data-testid="vendor-line-cancel-dialog"
      onCancel={event => { event.preventDefault(); close(); }}>
      <h2>{title}</h2>
      <p>{copy.cancelBody}</p>
      {error ? <p role="alert" ref={alert} tabIndex={-1}>{error}</p> : null}
      <div className="v3-invite-dialog-actions">
        <button type="button" className="btn pri" disabled={busy} data-testid="vendor-line-cancel-confirm" onClick={submit}>{copy.cancel}</button>
        <button type="button" className="v3-invite-text" disabled={busy} onClick={close}>{locale === "en" ? mgt190English.back : mgt190.back}</button>
      </div>
    </dialog>
  </>;
}
