"use client";

import React, { useId, useRef } from "react";
import type { Locale } from "@/i18n";
import { notificationSwitchCopy } from "@/i18n/lanes/brand-v3-notification-switch";
import { useNotificationPreferences } from "../v3/notifications/preferences";

type State = Pick<ReturnType<typeof useNotificationPreferences>, "prefs" | "channels" | "busy" | "failed" | "toggle" | "retry">;
type Props = { locale: Locale; persona: "tenant" | "owner"; lineHref?: string };

/** What stands in the panel (`te-noti-set`, `ow-noti-set`): the 3.0 card's two choices and three channels, with its own conditions for each link. */
export function NotificationSettingsBody({ locale, persona, lineHref, prefs, channels, busy, failed, toggle, retry }: Props & State) {
  const c = notificationSwitchCopy(locale), id = useId(), account = persona === "tenant" ? "/t/account" : undefined;
  const wait = <div className="b4-sk" aria-busy="true"><i /><i /><i /></div>;
  const unread = <div className="b4-empty"><p role="alert">{c.readFailed}</p><button type="button" className="b4-btn" onClick={retry}>{c.retry}</button></div>;
  if (prefs === undefined) return wait;
  if (prefs === null) return <>{unread}<p className="b4-m">{c.footer}</p></>;
  const link = (href: string, text: string) => <> <a className="b4-lk" href={href}>{text}</a></>;
  const setup = (value: string | null) => value ?? <>{c.unset}{account ? link(account, c.setup) : null}</>;
  return <>
    <div className="b4-form">{([["handoffAction", c.action, persona === "tenant" ? c.tenantDescription : c.actionDescription], ["handoffResult", c.result, c.resultDescription]] as const).map(([field, name, sub]) =>
      <div className="b4-ck" key={field}><input type="checkbox" id={`${id}-${field}`} checked={prefs[field]} aria-describedby={`${id}-${field}-sub`} aria-disabled={busy || undefined} onChange={() => toggle(field)} />
        <span><label htmlFor={`${id}-${field}`}><b>{name}</b></label><br /><span className="b4-m" id={`${id}-${field}-sub`}>{sub}</span></span></div>)}</div>
    {failed ? <p role="alert" className="b4-err">{c.saveFailed}</p> : null}
    <p className="b4-m">{c.footer}</p>
    {channels === undefined ? wait : channels === null ? unread : <dl className="b4-facts">
      <div><dt>{c.email}</dt><dd>{setup(channels.email)}</dd></div>
      <div><dt>{c.line}</dt><dd>{c[channels.line]}{channels.line === "notFriend" && channels.friendId && /^@[a-zA-Z0-9_-]+$/.test(channels.friendId) ? link(`https://line.me/R/ti/p/${encodeURIComponent(channels.friendId)}`, c.addFriend)
        : channels.line === "unlinked" && lineHref ? link(lineHref, c.link) : null}</dd></div>
      <div><dt>{c.mobile}</dt><dd>{setup(channels.phone)}</dd></div>
    </dl>}
  </>;
}

/** The last row of 通知: 「LINE／Email 通知」 opens the panel. The owner also reads there whether LINE is connected. */
export function NotificationSettingsV4({ orgId, close, ...props }: Props & { orgId: string; close: string }) {
  const state = useNotificationPreferences(props.persona, orgId), c = notificationSwitchCopy(props.locale);
  const box = useRef<HTMLDialogElement>(null), button = useRef<HTMLButtonElement>(null), id = useId();
  const shut = () => { box.current?.close(); button.current?.focus(); };
  return <>
    <ul className="b4-list"><li className="b4-open"><button ref={button} type="button" aria-haspopup="dialog" data-testid="b4-noti-settings" onClick={() => box.current?.showModal()}>
      <span>{c.title}{props.persona === "owner" && state.channels ? <span className="b4-noti-line b4-m">{`${c.line} ${c[state.channels.line]}`}</span> : null}</span>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></button></li></ul>
    <dialog ref={box} className="b4-dlg" aria-labelledby={id} onCancel={event => { event.preventDefault(); shut(); }}>
      <div className="b4-pn"><div className="hd"><h2 id={id} className="b4-h1">{c.title}</h2>
        <button type="button" className="b4-x" aria-label={close} onClick={shut}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
        <NotificationSettingsBody {...props} {...state} /></div>
    </dialog>
  </>;
}
