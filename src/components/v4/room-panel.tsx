"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { mgt172Copy } from "@/i18n/lanes/brand-v3-mgt172";
import { ToastRegion, type ToastMessage } from "../v3/kit/toast";
import { RoomInvitePanel } from "../v3/m/properties/room-invite-panel";

type Go = { label: string; href: string };
export type RoomPanel = {
  title: string; say: string; tone?: "danger" | "warn" | "ok"; facts: [string, string][];
  main?: Go; invite?: { targetId: string; place: string; callingCode?: string }; links: Go[];
};

/** kit.html 「面板」: from the right on the computer, from below on the phone. Escape, the cross or a press beside it
 * closes it, and the focus goes back to the room. The invitation is the 3.0 dialog, unchanged, on top of it. */
export function RoomPanelV4({ panel, close, locale, onClose }: { panel?: RoomPanel; close: string; locale: Locale; onClose: () => void }) {
  const box = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null), open = !!panel;
  const [toast, setToast] = useState<ToastMessage | null>(null), [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  useLayoutEffect(() => {
    const dialog = box.current;
    if (!open || !dialog) return;
    if (!dialog.open) dialog.showModal();
    heading.current?.focus();
    return () => dialog.close();
  }, [open]);
  return <>
    {panel ? <dialog ref={box} className="b4-dlg" aria-labelledby="b4-room-title" data-testid="b4-room-panel"
      onClose={event => { if (event.target === box.current) onClose(); }} onClick={event => { if (event.target === box.current) box.current.close(); }}>
      <div className="b4-pn">
        <div className="hd"><h2 id="b4-room-title" className="b4-h1" ref={heading} tabIndex={-1}>{panel.title}</h2>
          <button type="button" className="b4-x" aria-label={close} onClick={() => box.current?.close()}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
        <p className={`b4-say${panel.tone ? ` b4-st ${panel.tone}` : ""}`}>{panel.say}</p>
        {panel.facts.length ? <dl className="b4-facts">{panel.facts.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl> : null}
        <div className="b4-room-acts">
          {panel.main ? <Link className="b4-btn pri w" href={panel.main.href}>{panel.main.label}</Link>
            : panel.invite ? <RoomInvitePanel {...panel.invite} locale={locale} instance="-panel" onQueued={email => setToast({ id: Date.now(), text: mgt172Copy(locale).inviteSent.replace("{email}", email) })} /> : null}
          {panel.links.map(link => <Link key={link.href} className="b4-lk" href={link.href}>{link.label}</Link>)}
        </div>
      </div>
    </dialog> : null}
    {ready ? createPortal(<ToastRegion toast={toast} onDone={() => setToast(null)} />, document.body) : null}
  </>;
}
