"use client";
import React, { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { makeT, type Locale } from "../../../../i18n";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { staffInviteCopy } from "../../../../i18n/staff-invite";
import { errorText } from "../../../../i18n/errors";
import { PhoneField } from "../../../phone-field";
import { actionMgt172RoomInvite } from "../../../../server/mgt172-actions";
import { normalizePhone } from "../../../../server/lease-rules";
import { startPortalCopy } from "../../../../lib/portal-copy";
import { inviteQrSvg } from "../../../../lib/staff-invite-qr";
import { RoomInviteHeadV4, RoomInviteLinkV4 } from "../../../v4/room-invite";

export function RoomInvitePanel({ targetId, place, locale, callingCode = "+886", onQueued, instance = "" }: {
  targetId: string; place: string; locale: Locale; callingCode?: string; instance?:string; onQueued?: (maskedEmail: string) => void;
}) {
  const c = mgt172Copy(locale), t = makeT(locale), invite = staffInviteCopy(locale);
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const busy = useRef(false);
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  const [code, setCode] = useState(callingCode);
  const [result, setResult] = useState<{url:string;name:string} | null>(null);
  const [copied, setCopied] = useState(false), [qr, setQr] = useState(false), [copyFailed,setCopyFailed]=useState(false);
  // Read when it opens, so the first paint is the same in both looks.
  const [v4, setV4] = useState(false), [noName, setNoName] = useState(false), [badPhone, setBadPhone] = useState("");
  function close() { dialog.current?.close(); trigger.current?.focus(); setResult(null); setCopied(false); setQr(false); setCopyFailed(false); setError(""); setNoName(false); setBadPhone(""); router.refresh(); }
  return <>
    <button ref={trigger} className="btn o" type="button" data-testid="mgt172-room-invite-open" onClick={() => { setV4(document.documentElement.hasAttribute("data-brand-v4")); dialog.current?.showModal(); }}>{invite.text("invite")}</button>
    <dialog ref={dialog} className="v3-invite-dialog mgt172-invite-dialog" aria-label={invite.text("title", {place})}
      data-testid="mgt172-room-invite-panel" onCancel={event => {event.preventDefault(); if (!busy.current) close();}}>
      {result && v4 ? <RoomInviteLinkV4 {...result} title={invite.text("title", {place})} locale={locale} onClose={close} /> : result ? <>
        <h2 data-testid="mgt172-invite-created">{c.inviteCreated}</h2>
        <p>{c.linkSentence.replace("{name}", result.name)}</p>
        <button type="button" className="btn" data-testid="mgt172-room-copy" onClick={() => void startPortalCopy(Promise.resolve(result.url), navigator.clipboard ?? {}).then(outcome => {setCopied(outcome.ok);setCopyFailed(!outcome.ok);})}>{copied ? c.copied : invite.text("copy")}</button>
        {copyFailed && <input className="inp" readOnly value={result.url} aria-label={invite.text("copy")} onFocus={event=>event.currentTarget.select()} data-testid="mgt172-room-copy-fallback"/>}
        <button type="button" className="btn" data-testid="mgt172-room-qr" onClick={() => setQr(!qr)}>{c.qrCode}</button>
        {qr && <div className="v3-invite-qr" data-testid="mgt172-room-qr-image" dangerouslySetInnerHTML={{__html:inviteQrSvg(result.url)}} />}
        <button type="button" className="btn pri" data-testid="mgt172-room-done" onClick={close}>{t("s_7ec846c")}</button>
      </> : <>
        {v4 ? <RoomInviteHeadV4 title={invite.text("title", {place})} locale={locale} disabled={pending} onClose={close} /> : <h2>{invite.text("title", {place})}</h2>}
        <form data-testid="mgt172-room-invite-form" onInput={event => { if ((event.target as HTMLInputElement).name === "tenantPhone") setBadPhone(""); }} onSubmit={async event => {
          event.preventDefault();
          if (busy.current) return;
          const phone = String(new FormData(event.currentTarget).get("tenantPhone") ?? "");
          if (v4 && !normalizePhone(phone, code)) {
            setBadPhone(t(!phone.trim() ? "i_required" : code === "+886" ? "i_phone_mobile" : "i_phone"));
            event.currentTarget.querySelector<HTMLInputElement>('[name="tenantPhone"]')?.focus();
            return;
          }
          busy.current = true; setPending(true); setError("");
          try {
            const next = await actionMgt172RoomInvite(new FormData(event.currentTarget));
            if (next.state === "error") setError(errorText(t,next.error));
            else if (next.state === "link") setResult(next);
            else {
              if (next.state === "queued") onQueued?.(next.maskedEmail);
              close();
            }
          } catch { setError(errorText(t,"errors.generic")); }
          finally { busy.current = false; setPending(false); }
        }}>
          <input type="hidden" name="targetId" value={targetId} />
          <label className="f" htmlFor={`mgt172-name-${targetId}${instance}`}>{t("s_0c5acea")}</label>
          <input id={`mgt172-name-${targetId}${instance}`} className="inp" name="tenantName" required data-testid="mgt172-room-name"
            {...(v4 ? { "aria-invalid": noName || undefined, "aria-describedby": noName ? `mgt172-name-err-${targetId}${instance}` : undefined, onChange: () => setNoName(false),
              onInvalid: (event: React.FormEvent<HTMLInputElement>) => { event.preventDefault(); setNoName(true); event.currentTarget.focus(); } } : {})}/>
          {noName && <p className="v3-invite-field-err" id={`mgt172-name-err-${targetId}${instance}`} role="alert">{t("i_required")}</p>}
          <label className="f">{t("s_522cf12")}</label>
          <PhoneField name="tenantPhone" testId="mgt172-room-phone" callingCode={code} onCallingCode={next => { setCode(next); setBadPhone(""); }} invalid={Boolean(badPhone)} />
          {badPhone && <p className="v3-invite-field-err" role="alert" data-testid="mgt172-room-phone-error">{badPhone}</p>}
          {/* MGT-177-AC2: Email is optional (audit P-7); existing key i_owner_email_opt 「（選填）」. */}
          <label className="f" htmlFor={`mgt172-email-${targetId}${instance}`}>Email{locale === "en" ? " " : ""}{t("i_owner_email_opt")}</label>
          <input id={`mgt172-email-${targetId}${instance}`} type="email" className="inp" name="tenantEmail" data-testid="mgt172-room-email"/>
          {error && <p role="alert" data-testid="mgt172-room-error">{error}</p>}
          {/* R40-INVITE: solid 「送出邀請」 first, then an outline 取消 (both frames), with the app's existing button classes
              (theme.css keeps .btn.pri solid inside a dialog); the kit stylesheet is not on these pages. */}
          <div className="v3-invite-dialog-actions">
            <button type="submit" className="btn pri" disabled={pending} aria-busy={pending || undefined} data-testid="mgt172-room-send">{c.sendInvite}</button>
            <button type="button" className="btn" disabled={pending} onClick={close} data-testid="mgt172-room-cancel">{t("s_d94a8ea")}</button>
          </div>
        </form>
      </>}
    </dialog>
  </>;
}
