"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../../i18n";
import { notificationSwitchCopy } from "../../../i18n/lanes/brand-v3-notification-switch";
import type { NotificationPreferences } from "../../../server/notification-preferences";
import { NotificationSwitch } from "../m/settings/notify";

export type Persona = "tenant" | "owner" | "vendor";
export type Channels = { email: string | null; phone: string | null; company: string; orgId?: string;
  line: "linked" | "unlinked" | "notFriend" | "notAgreed"; friendId: string | null };
const endpoint = "/api/notifications/preferences";
const channelsEndpoint = "/api/notifications/channels";

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: "no-store", ...init });
  if (!response.ok) throw new Error("request failed");
  return response.json();
}

export async function savePreference(saved: NotificationPreferences, field: keyof NotificationPreferences,
  send = (changes: Partial<NotificationPreferences>) => json<NotificationPreferences>(endpoint, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(changes),
  })) {
  try { return { prefs: await send({ [field]: !saved[field] }), failed: false }; }
  catch { return { prefs: saved, failed: true }; }
}

function PreferenceSkeleton({ rows }: { rows: number }) {
  return <div aria-busy="true">
    <div className="v3-self-skeleton" aria-hidden="true">
      {Array.from({ length: rows }, (_, row) => <div key={row} className="v3-self-skeleton-row">
        <span /><span />
      </div>)}
    </div>
  </div>;
}

export function PreferenceCard({ locale, persona, prefs, channels, lineHref, busy = false, failed = false, toggle, agree, consentOpen = false, openConsent, closeConsent, retry }: {
  locale: Locale; persona: Persona; prefs: NotificationPreferences | null | undefined; channels: Channels | null | undefined;
  /** Where an unconnected LINE can be connected. Absent when LINE is off for this role. */
  lineHref?: string; busy?: boolean; failed?: boolean; toggle?: (field: keyof NotificationPreferences) => void;
  agree?: () => void; consentOpen?: boolean; openConsent?: () => void; closeConsent?: () => void; retry?: () => void;
}) {
  const c = notificationSwitchCopy(locale);
  const id = useId();
  const sheet = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (consentOpen && !sheet.current?.open) sheet.current?.showModal();
    if (!consentOpen && sheet.current?.open) sheet.current.close();
  }, [consentOpen]);
  const account = persona === "tenant" ? "/t/account" : persona === "vendor" ? "/vendor-account/account" : undefined;
  const rows = channels ? [
    { label: c.email, value: channels.email ?? c.unset, action: !channels.email && account ? <a className="v3-self-action" href={account}>{c.setup}</a> : null },
    { label: c.line, value: c[channels.line], action: channels.line === "notAgreed" ? <button type="button" className="v3-self-action" onClick={openConsent}>{c.agree}</button>
      : channels.line === "notFriend" && channels.friendId && /^@[a-zA-Z0-9_-]+$/.test(channels.friendId) ? <a className="v3-self-action" href={`https://line.me/R/ti/p/${encodeURIComponent(channels.friendId)}`}>{c.addFriend}</a>
      : channels.line === "unlinked" && lineHref ? <a className="v3-self-action" href={lineHref}>{c.link}</a> : null },
    { label: c.mobile, value: channels.phone ?? c.unset, action: !channels.phone && account ? <a className="v3-self-action" href={account}>{c.setup}</a> : null },
  ] : [];
  const readError = <div>
    <p role="alert" className="v3-notify-error">{c.readFailed}</p>
    <button type="button" className="v3-self-action" onClick={retry}>{c.retry}</button>
  </div>;
  return <section className="v3-self-notify" data-testid="self-notify" aria-labelledby={prefs === undefined ? undefined : `${id}-title`}>
    {prefs !== undefined && <h2 id={`${id}-title`}>{c.title}</h2>}
    {prefs === undefined ? <PreferenceSkeleton rows={5} /> : prefs === null ? readError : <>
      {channels === undefined ? <PreferenceSkeleton rows={3} />
        : channels === null ? readError : <dl className="v3-self-channels">
        {rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd data-tone="mute">{row.value}{row.action}</dd></div>)}
      </dl>}
      {([
        ["handoffAction", c.action, persona === "tenant" ? c.tenantDescription : c.actionDescription],
        ["handoffResult", c.result, c.resultDescription],
      ] as const).map(([field, label, sub]) => <div className="v3-notify-row" key={field}>
        <span className="v3-notify-text"><b id={`${id}-${field}`}>{label}</b><span className="v3-notify-sub" id={`${id}-${field}-sub`}>{sub}</span></span>
        <NotificationSwitch checked={prefs[field]} labelledBy={`${id}-${field}`} describedBy={`${id}-${field}-sub`}
          busy={busy} onToggle={() => toggle?.(field)} />
      </div>)}
    </>}
    {prefs !== undefined && <p className="v3-notify-foot">{c.footer}</p>}
    {failed && !consentOpen && <p role="alert" className="v3-notify-error">{c.saveFailed}</p>}
    {persona === "vendor" && channels && prefs && <dialog ref={sheet} className="v3-self-consent" aria-labelledby={`${id}-consent`}
      onCancel={event => { event.preventDefault(); if (!busy) closeConsent?.(); }}>
      <h2 id={`${id}-consent`}>{c.consentTitle}</h2>
      <p>{c.consentBody.replace("{company}", channels.company)}</p>
      {failed && consentOpen && <p role="alert" className="v3-notify-error">{c.saveFailed}</p>}
      <button type="button" className="v3-self-action v3-self-confirm" aria-busy={busy || undefined} onClick={busy ? undefined : agree}>{c.consentConfirm}</button>
      <button type="button" className="v3-self-action" aria-disabled={busy || undefined} onClick={busy ? undefined : closeConsent}>{c.cancel}</button>
    </dialog>}
  </section>;
}

/** The page's own reads and saves, shared by the 3.0 card and the 4.0 panel. */
export function useNotificationPreferences(persona: Persona, orgId: string) {
  const pageHeaders = React.useMemo(() => ({ "x-notification-persona": persona, "x-notification-org": orgId }), [persona, orgId]);
  const [prefs, setPrefs] = useState<NotificationPreferences | null | undefined>(undefined);
  const [channels, setChannels] = useState<Channels | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const lock = useRef(false);
  const [readRequest, setReadRequest] = useState({ channelsOnly: false });
  useEffect(() => {
    let active = true;
    if (readRequest.channelsOnly) {
      json<Channels>(channelsEndpoint, { headers: pageHeaders }).then(
        result => { if (active) setChannels(result); },
        () => { if (active) setChannels(null); },
      );
    } else {
      Promise.allSettled([json<NotificationPreferences>(endpoint, { headers: pageHeaders }), json<Channels>(channelsEndpoint, { headers: pageHeaders })]).then(([p, c]) => {
        if (active) {
          setPrefs(p.status === "fulfilled" ? p.value : null);
          setChannels(c.status === "fulfilled" ? c.value : null);
        }
      });
    }
    return () => { active = false; };
  }, [readRequest, pageHeaders]);
  function retry() {
    if (prefs === undefined || channels === undefined) return;
    setChannels(undefined);
    if (prefs === null) setPrefs(undefined);
    setReadRequest({ channelsOnly: prefs !== null });
  }
  async function toggle(field: keyof NotificationPreferences) {
    if (lock.current || !prefs) return;
    lock.current = true; setBusy(true); setFailed(false);
    const saved = prefs;
    setPrefs({ ...saved, [field]: !saved[field] });
    const next = await savePreference(saved, field, changes => json<NotificationPreferences>(endpoint, {
      method: "PATCH", headers: { ...pageHeaders, "Content-Type": "application/json" }, body: JSON.stringify(changes),
    }));
    setPrefs(next.prefs); setFailed(next.failed); setBusy(false); lock.current = false;
  }
  async function agree() {
    if (lock.current) return;
    lock.current = true; setBusy(true); setFailed(false);
    try { setChannels(await json<Channels>(channelsEndpoint, { method: "POST", headers: pageHeaders })); setConsentOpen(false); }
    catch { setFailed(true); }
    finally { setBusy(false); lock.current = false; }
  }
  return { prefs, channels, busy, failed, toggle, agree, consentOpen, retry,
    openConsent: () => { setFailed(false); setConsentOpen(true); }, closeConsent: () => { setFailed(false); setConsentOpen(false); } };
}

export function NotificationPreferencesPanel({ locale, persona, orgId, lineHref }: { locale: Locale; persona: Persona; orgId: string; lineHref?: string }) {
  const state = useNotificationPreferences(persona, orgId);
  return <><link rel="stylesheet" href="/brand/v3/notification-switch.css" />
    <PreferenceCard {...state} {...{ locale, persona, lineHref }} /></>;
}

export function TokenNotificationSignIn({ locale }: { locale: Locale }) {
  const c = notificationSwitchCopy(locale);
  return <><div className="v-token-lead"><h1>{c.pageTitle}</h1></div><section className="v-token-card"><h2>{c.title}</h2><p>{c.tokenBody}</p>
    <a className="v-token-primary" href="/login?next=%2Fvendor-account%2Fnotifications">{c.signIn}</a></section></>;
}
