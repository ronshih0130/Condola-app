"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../../i18n";
import { notificationSwitchCopy } from "../../../i18n/lanes/brand-v3-notification-switch";
import { brandV3NotifyCopy } from "../../../i18n/lanes/brand-v3-r5-notify";
import type { NotificationPreferences } from "../../../server/notification-preferences";
import { Card } from "../kit/card";
import { Button } from "../kit/button";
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

export function PreferenceCard({ locale, persona, prefs, channels, busy = false, failed = false, toggle, agree, consentOpen = false, openConsent, closeConsent }: {
  locale: Locale; persona: Persona; prefs: NotificationPreferences; channels: Channels;
  busy?: boolean; failed?: boolean; toggle?: (field: keyof NotificationPreferences) => void;
  agree?: () => void; consentOpen?: boolean; openConsent?: () => void; closeConsent?: () => void;
}) {
  const c = notificationSwitchCopy(locale);
  const id = useId();
  const sheet = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (consentOpen && !sheet.current?.open) sheet.current?.showModal();
    if (!consentOpen && sheet.current?.open) sheet.current.close();
  }, [consentOpen]);
  const account = persona === "tenant" ? "/t/account" : persona === "vendor" ? "/vendor-account/account" : undefined;
  const lineHref = channels.orgId ? `/${persona === "tenant" ? "t" : persona === "owner" ? "o" : "v"}/liff?org=${encodeURIComponent(channels.orgId)}` : undefined;
  const rows = [
    { label: c.email, value: channels.email ?? c.unset, action: !channels.email && account ? <Button variant="text" href={account}>{c.setup}</Button> : null },
    { label: c.line, value: c[channels.line], action: channels.line === "notAgreed" ? <Button variant="text" onClick={openConsent}>{c.agree}</Button>
      : channels.line === "notFriend" && channels.friendId && /^@[a-zA-Z0-9_-]+$/.test(channels.friendId) ? <Button variant="text" href={`https://line.me/R/ti/p/${encodeURIComponent(channels.friendId)}`}>{c.addFriend}</Button>
      : channels.line === "unlinked" && lineHref ? <Button variant="text" href={lineHref}>{c.link}</Button> : null },
    { label: c.mobile, value: channels.phone ?? c.unset, action: !channels.phone && account ? <Button variant="text" href={account}>{c.setup}</Button> : null },
  ];
  return <Card title={c.title} className="v3-self-notify" data-testid="self-notify">
    <dl className="v3-self-channels">
      {rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd data-tone="mute">{row.value}{row.action}</dd></div>)}
    </dl>
    {([
      ["handoffAction", c.action, persona === "tenant" ? c.tenantDescription : c.actionDescription],
      ["handoffResult", c.result, c.resultDescription],
    ] as const).map(([field, label, sub]) => <div className="v3-notify-row" key={field}>
      <span className="v3-notify-text"><b id={`${id}-${field}`}>{label}</b><span className="v3-notify-sub" id={`${id}-${field}-sub`}>{sub}</span></span>
      <NotificationSwitch checked={prefs[field]} labelledBy={`${id}-${field}`} describedBy={`${id}-${field}-sub`}
        busy={busy} onToggle={() => toggle?.(field)} />
    </div>)}
    <p className="v3-notify-foot">{c.footer}</p>
    {failed && <p role="alert" className="v3-notify-error">{brandV3NotifyCopy(locale).saveFailed}</p>}
    {persona === "vendor" && <dialog ref={sheet} className="v-token-sheet v3-self-consent" aria-labelledby={`${id}-consent`}
      onCancel={event => { event.preventDefault(); if (!busy) closeConsent?.(); }}>
      <h2 id={`${id}-consent`}>{c.consentTitle}</h2>
      <p>{c.consentBody.replace("{company}", channels.company)}</p>
      {failed && <p role="alert" className="v3-notify-error">{brandV3NotifyCopy(locale).saveFailed}</p>}
      <Button block busy={busy} onClick={agree}>{c.consentConfirm}</Button>
      <Button block variant="text" disabled={busy} onClick={closeConsent}>{c.cancel}</Button>
    </dialog>}
  </Card>;
}

export function NotificationPreferencesPanel({ locale, persona }: { locale: Locale; persona: Persona }) {
  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [channels, setChannels] = useState<Channels | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    let active = true;
    Promise.all([json<NotificationPreferences>(endpoint), json<Channels>(channelsEndpoint)]).then(([p, c]) => {
      if (active) { setPrefs(p); setChannels(c); }
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, []);
  if (!prefs || !channels) return <div aria-busy={!failed} />;
  async function toggle(field: keyof NotificationPreferences) {
    if (lock.current || !prefs) return;
    lock.current = true; setBusy(true); setFailed(false);
    const saved = prefs;
    setPrefs({ ...saved, [field]: !saved[field] });
    const next = await savePreference(saved, field);
    setPrefs(next.prefs); setFailed(next.failed); setBusy(false); lock.current = false;
  }
  async function agree() {
    if (lock.current) return;
    lock.current = true; setBusy(true); setFailed(false);
    try { setChannels(await json<Channels>(channelsEndpoint, { method: "POST" })); setConsentOpen(false); }
    catch { setFailed(true); }
    finally { setBusy(false); lock.current = false; }
  }
  return <><link rel="stylesheet" href="/brand/v3/settings-notify.css" /><link rel="stylesheet" href="/brand/v3/notification-switch.css" />
    <PreferenceCard {...{ locale, persona, prefs, channels, busy, failed, toggle, agree, consentOpen }}
      openConsent={() => { setFailed(false); setConsentOpen(true); }} closeConsent={() => { setFailed(false); setConsentOpen(false); }} /></>;
}

export function TokenNotificationSignIn({ locale }: { locale: Locale }) {
  const c = notificationSwitchCopy(locale);
  return <><div className="v-token-lead"><h1>{c.pageTitle}</h1></div><section className="v-token-card"><h2>{c.title}</h2><p>{c.tokenBody}</p>
    <a className="v-token-primary" href="/login?next=%2Fvendor-account%2Fnotifications">{c.signIn}</a></section></>;
}
