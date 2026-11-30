"use client";

import React, { useEffect, useRef } from "react";

/** §6.2 Toast (lab toast10), for approved success messages only (errors stay on the page). One at a time: a new
 * toast replaces the old one. role="status" aria-live="polite" on a region that is always mounted, so the change is
 * announced. Without an action it leaves after 4s, paused while hovered or focused. With 「復原」 it stays until the
 * next user action elsewhere or until the page is left (WCAG 2.2.1); moving focus is not an action, so Tab, arrows and
 * the other navigation keys never close it, and a keyboard user can always Tab to 「復原」. Render the region right
 * after the control that triggers the toast, so 「復原」 is the next Tab stop. No stacking, no bottom sheet, no ×. */
export type ToastMessage = { id: string | number; text: string; action?: { label: string; onAction: () => void } };
export const TOAST_MS = 4000;
/** Keys that only move focus or scroll, or are modifiers on their own: never "the next action". */
const NAVIGATION_KEYS = new Set(["Tab", "Shift", "Control", "Alt", "Meta", "CapsLock", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown", "F6"]);
export function isNavigationKey(key: string) { return NAVIGATION_KEYS.has(key); }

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
      // Stays until the next action outside the toast (a pointer press, or a key that is not focus navigation), or
      // until unmount. Tab and the other navigation keys pass, so the keyboard can reach 「復原」.
      const outside = (event: Event) => { if (!(event.target instanceof Node) || !node.contains(event.target)) done.current(); };
      const key = (event: KeyboardEvent) => { if (!isNavigationKey(event.key)) outside(event); };
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("keydown", key, true);
      return () => { document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", key, true); };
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
