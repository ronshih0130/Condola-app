"use client";

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Locale } from "../../../../i18n";

// MGT-143 AC1/2/5, original approved R6-FAB. These are presentation choices, not permission grants.
// The future manager shell supplies only independently admitted, implemented destinations; each writer re-admits.
export const QUICK_ACTIONS = ["photo-repair", "record-money", "expense"] as const;
export type QuickAction = typeof QUICK_ACTIONS[number];
const labels = { "photo-repair": "拍照建立報修", "record-money": "記錄收到的錢", expense: "記一筆支出" } as const;

export function ManagerQuickActions({ locale, available, onChoose }: {
  locale: Locale; available: readonly QuickAction[]; onChoose: (action: QuickAction) => void;
}) {
  const actions = QUICK_ACTIONS.filter(action => available.includes(action));
  const title = useId(), dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const [phone, setPhone] = useState(false);
  const [open, setOpen] = useState(false);
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const shown = locale === "zh-TW" && phone && actions.length > 0;
  useEffect(() => {
    const query = window.matchMedia("(min-width: 64em)");
    const update = () => {
      if (query.matches && dialog.current?.open) dialog.current.close();
      setPhone(!query.matches);
    };
    update(); query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    if (!shown) {
      if (dialog.current?.open) dialog.current.close();
      setOpen(false);
    }
  }, [shown]);
  // Brand 4.0: the button stands in the top bar, between search and the avatar, before the first paint. Its menu goes with
  // it: a phone search hides the page, and a menu opened in there would block the screen unseen. 3.0 keeps the round one.
  useLayoutEffect(() => {
    if (!shown || !document.documentElement.hasAttribute("data-brand-v4")) return;
    const next = document.querySelector(".v3-shell > .appbar > :is(.shell-bell,.shell-avatar)");
    if (!next) return;
    const place = document.createElement("span");
    place.className = "shell-add";
    next.before(place); setBar(place);
    return () => { setBar(null); place.remove(); };
  }, [shown]);
  const show = () => {
    if (!dialog.current || dialog.current.open) return;
    if (bar) dialog.current.style.setProperty("--quick-top", `${bar.closest(".appbar")!.getBoundingClientRect().bottom}px`);
    dialog.current.showModal(); setOpen(true);
  };
  const close = () => { if (dialog.current?.open) dialog.current.close(); };
  if (!shown) return null;
  const content = <>
    <button ref={trigger} type="button" className="v3-quick-trigger" aria-label="快速動作" aria-haspopup="dialog" aria-expanded={open}
      onClick={show}>＋</button>
    <dialog ref={dialog} className="v3-quick-sheet" aria-labelledby={title}
      onClose={() => { setOpen(false); trigger.current?.focus(); }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
      }}>
      <h2 id={title}>快速動作</h2>
      {actions.map(action => <button key={action} type="button" className="v3-quick-action" onClick={() => { close(); onChoose(action); }}>
        <span>{labels[action]}</span>{action === "record-money" ? <span>現金、轉帳</span> : null}
      </button>)}
      <p>只會出現你有權限做的動作。</p>
    </dialog>
  </>;
  return bar ? createPortal(content, bar) : content;
}
