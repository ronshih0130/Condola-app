"use client";

import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { contactReplaced } from "../lib/owner-contact";
import { inviteCardCopy } from "../i18n/lanes/brand-v3-invite-card";
import { useLocale, useT } from "./locale";

/** Keep the original inputs and the server form action. Observe only this
 * field, including changes from paste, and remove the hint on undo. */
export function OwnerContactField({ field, saved, open, children }: {
  field: "email" | "phone"; saved: string; open: boolean; children: ReactNode;
}) {
  const [value, setValue] = useState(saved);

  return <div className="fg" onChange={event => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.name === field) setValue(input.value);
  }}>
    {children}
    <ContactWarning field={field} saved={saved} value={value} open={open} />
  </div>;
}

export function ContactWarning({ field, saved, value, open }: {
  field: "email" | "phone"; saved: string | null; value: string; open?: boolean;
}) {
  const copy = inviteCardCopy(useLocale());
  if (!open || !contactReplaced(field, saved, value)) return null;
  return <div className="hint" role="status" style={{ color: "var(--c-warning, var(--warn))", fontWeight: 600, fontSize: "0.9em", lineHeight: 1.5 }}>{copy.correctionWarning}</div>;
}

/** MGT-160-AC10 / MGT-177-AC9. Opening the preview is local. Only the existing, separate
 * issue control reads the authoritative recipient and creates a new link. */
export function OwnerInviteArea({ kind = "owner", scroll = true, withdrawn, canInvite, name, phone, email, jump, children }: {
  /** The page already shows the invitation card: go to it instead of opening one here. */
  jump?: string;
  kind?: "owner" | "tenant"; scroll?: boolean; withdrawn: boolean; canInvite: boolean; name: string; phone: string | null; email: string | null; children: ReactNode;
}) {
  const t = useT();
  const copy = inviteCardCopy(useLocale());
  const [open, setOpen] = useState(false);
  const notice = useRef<HTMLElement>(null);
  // Saving returns to the same address, so the page keeps its scroll position and a phone would not show this.
  // Moving focus here also makes a screen reader read it out.
  useEffect(() => {
    if (!withdrawn || !scroll) return;
    notice.current?.focus({ preventScroll: true });
    notice.current?.scrollIntoView({ block: "center" });
  }, [withdrawn, scroll]);
  return <>
    {withdrawn && <section ref={notice} tabIndex={-1} style={{ outline: "none" }} className="card pad row wrap" data-testid={`${kind}-invite-withdrawn`} data-state="none">
      <p role="status" style={{ margin: 0 }}>{copy.correctionSaved}</p>
      <span className="sp" />
      {jump ? <a className="btn pri" href={jump}>{t(kind === "tenant" ? "es_TEN_action" : "i_dash_step3")}</a> : canInvite && <button type="button" className="btn pri" aria-expanded={open} aria-controls={`${kind}-reinvite`}
        onClick={() => setOpen(!open)}>{t(kind === "tenant" ? "es_TEN_action" : "i_dash_step3")}</button>}
    </section>}
    {withdrawn && open && canInvite && <div id={`${kind}-reinvite`} className="card pad">
      <label className="f">{t("i_name")}<input className="inp" readOnly value={name} /></label>
      <label className="f">{t("i_phone_label")}<input className="inp" readOnly value={phone ?? ""} /></label>
      <label className="f">{t(kind === "tenant" ? "i_invite_email" : "i_owner_email")}<input className="inp" readOnly value={email ?? ""} /></label>
    </div>}
    {(!withdrawn || (canInvite && open)) && children}
  </>;
}
