"use client";

import React, { useLayoutEffect, useRef, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "@/components/link";
import { panelClosed } from "./panel-closed";

/**
 * A 4.0 panel for a screen that has its own address: a sheet on the phone, a side panel on the computer. The server
 * sends it open, so it also works with scripts off. It turns modal in a layout effect, before the form inside moves
 * the focus to a field with an error.
 */
export function SheetV4({ title, close, back, children }: { title: string; close: string; back: string | { cancel: () => void; busy: boolean }; children: ReactNode }) {
  const box = useRef<HTMLDialogElement>(null), router = useRouter();
  useLayoutEffect(() => {
    const dialog = box.current;
    if (!dialog || dialog.matches(":modal")) return;
    dialog.removeAttribute("open");
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={box} open className="b4-dlg" aria-labelledby="b4-sheet-title" onCancel={event => {
    event.preventDefault();
    if (typeof back === "string") router.push(back, { scroll: false }); else back.cancel();
  }} onClose={typeof back === "string" ? undefined : () => panelClosed(box.current, back.busy, back.cancel)}>
    <div className="b4-pn">
      <div className="hd"><h2 id="b4-sheet-title" className="b4-h1">{title}</h2>
        {typeof back === "string" && <Link className="b4-x" href={back} scroll={false} aria-label={close} data-testid="b4-sheet-close"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></Link>}</div>
      {children}
    </div>
  </dialog>;
}
