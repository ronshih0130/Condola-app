"use client";

import { drawerFocusKey, restoreListFocus, takeListFocus } from "./list-focus";
import React, { useEffect, useRef, useState } from "react";

// B-057 shared drawer shell (MGT-112-AC4, MGT-113-AC6/AC7): a right-hand panel (~400px) at 1280 and a bottom sheet at
// 390 (CSS only, ops-drawer.css). The drawer is URL state rendered by the server; this shell only moves focus in,
// keeps Tab inside, and closes with Escape by following the drawer's own 「關閉」 link (marked data-ops-close; a
// Next Link with scroll={false}), so the list position, search and filter stay. Closing never writes anything.

export function OpsDrawer({ titleId, children, testId }: {
  titleId: string; closeHref?: string; children: React.ReactNode; testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const doc = root.ownerDocument;
    const captured = takeListFocus(doc);
    const routeKey = drawerFocusKey(doc.defaultView?.location.search ?? "");
    const active = doc.activeElement as HTMLElement | null;
    // A non-drawer action may leave a capture across client navigation (e.g. to ?lease=).
    const candidate = routeKey && captured?.dataset.focusKey?.replace(/:row$/, "") === routeKey ? captured : active;
    // Direct URL navigation must not reuse an unrelated earlier list action.
    const before = routeKey && candidate?.dataset.focusKey?.replace(/:row$/, "") !== routeKey ? null : candidate;
    const key = before?.dataset.focusKey ?? routeKey;
    root?.querySelector<HTMLElement>("input, select, textarea, button, [href]")?.focus();
    return () => {
      // The URL close commits the replacement list before the next paint.
      doc.defaultView?.requestAnimationFrame(() => restoreListFocus(doc, before, key));
    };
  }, []);
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.preventDefault(); ref.current?.querySelector<HTMLElement>("[data-ops-close]")?.click(); return; }
    if (event.key !== "Tab" || !ref.current) return;
    const items = [...ref.current.querySelectorAll<HTMLElement>("button, input, select, textarea, [href]")].filter(el => !el.hasAttribute("disabled"));
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1], active = ref.current.ownerDocument.activeElement;
    if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
  };
  return <div className="v3-ops-layer">
    <div className="v3-ops-scrim" aria-hidden="true" />
    <div ref={ref} className="v3-ops-drawer" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onKeyDown} data-testid={testId}>
      <span className="v3-ops-grab" aria-hidden="true" />
      {children}
    </div>
  </div>;
}

/** MGT-116-AC7: only a user gesture can hand the URL to the system share sheet. */
export function DispatchLink({ link, shareLabel, copyLabel, copied, failed, quiet = false }: {
  /** LINE already has the message: no solid button. */
  quiet?: boolean; link: string; shareLabel: string; copyLabel: string; copied: string; failed: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [canShare, setCanShare] = useState(false);
  const [feedback, setFeedback] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    try {
      setCanShare(typeof navigator.share === "function" && navigator.canShare?.({ url: link }) === true);
    } catch { setCanShare(false); }
    return () => clearTimeout(timer.current);
  }, [link]);
  async function share() {
    try { await navigator.share({ url: link }); }
    catch { /* Cancellation and unsupported targets leave the copy button available. */ }
  }
  async function copy() {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(link);
      setFeedback("copied");
      timer.current = setTimeout(() => setFeedback(null), 4000);
    } catch {
      input.current?.focus();
      input.current?.select();
      setFeedback("failed");
    }
  }
  return <>
    <input ref={input} className="v3-ops-link" type="text" readOnly value={link} aria-label={copyLabel} />
    {feedback === "failed" ? <p className="v3-ops-note" role="alert">{failed}</p> : null}
    <div className="v3-ops-drawer-foot">
      {canShare ? <button type="button" className={quiet ? "btn" : "btn pri"} onClick={share}>{shareLabel}</button> : null}
      <button type="button" className={canShare || quiet ? "btn" : "btn pri"} data-testid="ops-copy-link" onClick={copy}>{copyLabel}</button>
      <p className="v3-ops-toast" role="status" aria-live="polite">{feedback === "copied" ? copied : null}</p>
    </div>
  </>;
}

/** R10-DISPATCH-VEN: the 內部維修／廠商 switch shows one group; the hidden group's fields are disabled (not sent). */
export function DispatchHandlerSwitch({ internalLabel, vendorLabel, internal, vendor, initial = "internal", vendorAvailable }: {
  internalLabel: string; vendorLabel: string; internal: React.ReactNode; vendor: React.ReactNode;
  initial?: "internal" | "vendor"; vendorAvailable: boolean;
}) {
  const [kind, setKind] = useState<"internal" | "vendor">(vendorAvailable ? initial : "internal");
  return <>
    {vendorAvailable && <fieldset className="v3-ops-switch"><legend className="sr-only">{internalLabel}／{vendorLabel}</legend>
      {(["internal", "vendor"] as const).map(value => <label key={value} className={kind === value ? "on" : undefined}>
        <input type="radio" name="handler" value={value} checked={kind === value} onChange={() => setKind(value)} />
        {value === "internal" ? internalLabel : vendorLabel}</label>)}
    </fieldset>}
    {!vendorAvailable && <input type="hidden" name="handler" value="internal" />}
    <fieldset className="v3-ops-group" disabled={kind !== "internal"} hidden={kind !== "internal"}>{internal}</fieldset>
    {vendorAvailable && <fieldset className="v3-ops-group" disabled={kind !== "vendor"} hidden={kind !== "vendor"}>{vendor}</fieldset>}
  </>;
}
