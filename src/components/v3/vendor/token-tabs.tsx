"use client";

import React, { useId, useRef, type ReactNode } from "react";
import type { Locale } from "../../../i18n";
import { vendorTokenCopy } from "../../../i18n/lanes/brand-v3-vendor-token";
import { ownStatusCopy } from "../../../i18n/lanes/brand-v3-own-status";
import { ShellIcon } from "../shell/icon";

/** V-TOKEN-TABS: the shell's tabs and the sheet they open. The rest of the shell is drawn on the server. */
export function VendorTokenTabs({ locale, notificationHref, loginEntry }: { locale: Locale; notificationHref?: string; loginEntry?: ReactNode }) {
  const copy = vendorTokenCopy(locale);
  const dialog = useRef<HTMLDialogElement>(null);
  const sheetTitle = useId();
  const sheetBody = useId();
  const tabs = [
    { label: copy.workbench, icon: "tool" as const },
    { label: ownStatusCopy(locale).vendorTab, icon: "coin" as const },
    { label: copy.notifications, icon: "bell" as const },
  ];
  function open() { dialog.current?.showModal(); }
  function close() { dialog.current?.close(); }
  return <>
    <nav className="v-token-tabs" aria-label={copy.navigation}>
      {tabs.map(tab => tab.icon === "bell" && notificationHref ? <a key={tab.icon} href={notificationHref}><ShellIcon name={tab.icon} /><span>{tab.label}</span></a> : <button key={tab.icon} type="button" onClick={open} aria-haspopup="dialog">
        <ShellIcon name={tab.icon} /><span>{tab.label}</span>
      </button>)}
    </nav>
    <dialog ref={dialog} className="v-token-sheet" aria-labelledby={sheetTitle} aria-describedby={sheetBody}>
      <h2 id={sheetTitle}>{copy.sheetTitle}</h2><p id={sheetBody}>{copy.sheetBody}</p>
      <button className="v-token-primary" type="button" onClick={close} autoFocus>{copy.back}</button>
      {loginEntry}
    </dialog>
  </>;
}
