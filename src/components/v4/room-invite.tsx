"use client";

import React, { useState } from "react";
import { makeT, type Locale } from "../../i18n";
import { inviteCardCopy } from "../../i18n/lanes/brand-v3-invite-card";
import { mgt172Copy } from "../../i18n/lanes/brand-v3-mgt172";
import { staffInviteCopy } from "../../i18n/staff-invite";
import { startPortalCopy } from "../../lib/portal-copy";
import { inviteQrSvg } from "../../lib/staff-invite-qr";

export function RoomInviteHeadV4({ title, locale, disabled, onClose }: { title: string; locale: Locale; disabled?: boolean; onClose: () => void }) {
  return <div className="v3-invite-hd"><h2>{title}</h2>
    <button type="button" className="v3-invite-x" aria-label={inviteCardCopy(locale).close} disabled={disabled} onClick={onClose} data-testid="b4-invite-x">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>;
}

/** 「邀請已建立」 in 4.0: nobody sends this link, so 「複製連結」 is the main button. Same link, same words as 3.0. */
export function RoomInviteLinkV4({ url, name, title, locale, onClose }: { url: string; name: string; title: string; locale: Locale; onClose: () => void }) {
  const c = mgt172Copy(locale), t = makeT(locale), copyWord = staffInviteCopy(locale).text("copy");
  const [copied, setCopied] = useState<"yes" | "refused" | null>(null), [qr, setQr] = useState(false);
  if (qr) return <>
    <RoomInviteHeadV4 title={title} locale={locale} onClose={onClose} />
    <div className="v3-invite-qr" data-testid="mgt172-room-qr-image" dangerouslySetInnerHTML={{ __html: inviteQrSvg(url) }} />
    <div className="v3-invite-dialog-actions"><button type="button" className="btn pri" data-testid="mgt172-room-done" onClick={onClose}>{t("s_7ec846c")}</button></div>
  </>;
  return <>
    <RoomInviteHeadV4 title={c.inviteCreated} locale={locale} onClose={onClose} />
    <p data-testid="mgt172-invite-created">{c.linkSentence.replace("{name}", () => name)}</p>
    {copied === "refused" ? <>
      <p className="v3-invite-warn" role="alert">{t("i_portal_copy_failed")}</p>
      <input className="inp" readOnly value={url} aria-label={copyWord} onFocus={event => event.currentTarget.select()} data-testid="mgt172-room-copy-fallback" />
    </> : null}
    <div className="v3-invite-dialog-actions">
      <button type="button" className="btn pri" data-testid="mgt172-room-copy" onClick={() => void startPortalCopy(Promise.resolve(url), navigator.clipboard ?? {}).then(outcome => setCopied(outcome.ok ? "yes" : "refused"))}>
        {copied === "refused" ? t("i_portal_copy_manual") : copyWord}</button>
      <p role="status" className="v3-invite-ok">{copied === "yes" ? c.copied : ""}</p>
      <button type="button" className="btn" data-testid="mgt172-room-qr" onClick={() => setQr(true)}>{c.qrCode}</button>
      <button type="button" className="v3-invite-quiet" data-testid="mgt172-room-done" onClick={onClose}>{t("s_7ec846c")}</button>
    </div>
  </>;
}
