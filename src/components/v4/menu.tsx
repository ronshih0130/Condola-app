"use client";

import { useEffect, useRef, type MouseEvent, type ReactNode } from "react";

/** kit.html 「選單」: the first item gets the focus; Escape or a press outside closes it and the focus returns to the button.
 * A native <details>, so it also opens with scripts off. A dialog opened from an item stays inside, so the menu stays open under it. */
export function MenuV4({ label, open, children }: { label: string; open?: boolean; children: ReactNode }) {
  const box = useRef<HTMLDetailsElement>(null), button = useRef<HTMLElement>(null);
  useEffect(() => {
    const inDialog = (event: Event) => event.target instanceof Element && !!event.target.closest("dialog");
    const outside = (event: Event) => { if (box.current?.open && event.target instanceof Node && !box.current.contains(event.target)) box.current.open = false; };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !box.current?.open || inDialog(event) || box.current.querySelector("dialog[open]")) return;
      box.current.open = false; button.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", key); };
  }, []);
  // An item that points at a closed part of this page opens that part.
  function follow(event: MouseEvent) {
    const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
    if (!link || !box.current) return;
    const target = document.getElementById(link.getAttribute("href")!.slice(1));
    box.current.open = false;
    if (!(target instanceof HTMLDetailsElement)) return;
    event.preventDefault();
    target.open = true;
    target.scrollIntoView();
    target.querySelector("summary")?.focus();
  }
  return <details ref={box} className="b4-mw" open={open} onToggle={() => { if (box.current?.open) box.current.querySelector<HTMLElement>(".b4-menu :is(a,button)")?.focus(); }}>
    <summary ref={button} className="b4-btn">{label}</summary>
    <div className="b4-menu" onClick={follow}>{children}</div>
  </details>;
}
