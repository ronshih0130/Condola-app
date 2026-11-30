"use client";

import React, { useEffect, useRef } from "react";

/** §6.2 Toast (lab toast10), for approved success messages only (errors stay on the page). One at a time: a new
 * toast replaces the old one. role="status" aria-live="polite" on a region that is always mounted, so the change is
 * announced. Without an action it leaves after 4s, paused while hovered or focused. With 「復原」 it stays until the
 * next user action elsewhere or until the page is left (WCAG 2.2.1). No stacking, no bottom sheet, no ×. */
export type ToastMessage = { id: string | number; text: string; action?: { label: string; onAction: () => void } };
export const TOAST_MS = 4000;

export function ToastView({ toast, onAction }: { toast: ToastMessage; onAction?: () => void }) {
  return <div className="v3k-toast" data-toast={toast.id}>
    <span>{toast.text}</span>
    {toast.action ? <button type="button" className="v3k v3k-btn v3k-btn-text" onClick={onAction ?? toast.action.onAction}>{toast.action.label}</button> : null}
  </div>;
}

export function ToastRegion({ toast, onDone, className }: { toast: ToastMessage | null; onDone: () => void; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    const node = ref.current;
    if (!toast || !node) return;
    if (toast.action) {
      // Stays until the next action outside the toast (a pointer press or a key press), or until unmount.
      const outside = (event: Event) => { if (!(event.target instanceof Node) || !node.contains(event.target)) done.current(); };
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("keydown", outside, true);
      return () => { document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", outside, true); };
    }
    let left = TOAST_MS, started = Date.now(), timer: ReturnType<typeof setTimeout> | undefined;
    let hovered = false, focused = false;
    const run = () => { started = Date.now(); timer = setTimeout(() => done.current(), left); };
    const pause = () => { if (timer === undefined) return; clearTimeout(timer); timer = undefined; left -= Date.now() - started; };
    const sync = () => { if (hovered || focused) pause(); else if (timer === undefined) run(); };
    const enter = () => { hovered = true; sync(); }, leave = () => { hovered = false; sync(); };
    const focusIn = () => { focused = true; sync(); };
    const focusOut = (event: FocusEvent) => { if (!(event.relatedTarget instanceof Node) || !node.contains(event.relatedTarget)) { focused = false; sync(); } };
    node.addEventListener("pointerenter", enter); node.addEventListener("pointerleave", leave);
    node.addEventListener("focusin", focusIn); node.addEventListener("focusout", focusOut);
    run();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      node.removeEventListener("pointerenter", enter); node.removeEventListener("pointerleave", leave);
      node.removeEventListener("focusin", focusIn); node.removeEventListener("focusout", focusOut);
    };
  }, [toast]);
  return <div ref={ref} className={["v3k", "v3k-toast-region", className ?? ""].filter(Boolean).join(" ")} role="status" aria-live="polite">
    {toast ? <ToastView key={toast.id} toast={toast} onAction={toast.action ? () => { toast.action?.onAction(); done.current(); } : undefined} /> : null}
  </div>;
}
