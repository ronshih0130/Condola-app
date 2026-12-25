"use client";

import React, { useEffect, useId, useRef, type ReactNode } from "react";
import { panelClosed } from "./panel-closed";

/** The button of a long form and the panel it opens (hub wave5 `l-send`): a sheet on the phone, a side panel on the computer.
 * The form stays mounted, so what was filled in is still there after closing. While it is being sent it stays open. */
export function SendSheet({ label, title, close, busy, alert, children }: { label: string; title: string; close: string; busy: boolean; /** what a refused send says inside the form */ alert?: string; children: ReactNode }) {
  const box = useRef<HTMLDialogElement>(null), button = useRef<HTMLButtonElement>(null), id = useId();
  // The message stands below the button, which is the end of a scrolling panel.
  useEffect(() => { if (alert && !busy) box.current?.querySelector('[role="alert"]')?.scrollIntoView({ block: "nearest" }); }, [alert, busy]);
  const shut = () => { if (busy) return; box.current?.close(); button.current?.focus(); };
  return <>
    <button ref={button} type="button" className="b4-btn pri wide" aria-haspopup="dialog" data-testid="b4-send-open" onClick={() => box.current?.showModal()}>{label}</button>
    <dialog ref={box} className="b4-dlg" aria-labelledby={id} onCancel={event => { event.preventDefault(); shut(); }} onClose={() => panelClosed(box.current, busy)}>
      <div className="b4-pn"><div className="hd"><h2 id={id} className="b4-h1">{title}</h2>
        <button type="button" className="b4-x" aria-label={close} disabled={busy} onClick={shut}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
        {children}</div>
    </dialog>
  </>;
}
