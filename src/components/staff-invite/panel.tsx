"use client";

import React, { useState, type FormEvent, type ReactNode } from "react";
import { staffInviteCopy } from "../../i18n/staff-invite";
import { staffInviteApiPath, staffInvitePath, staffRoomInviteApiPath, staffRoomInvitePath, leaseWizardPath, type InviteOptions, type InviteScreen } from "../../lib/staff-invite";
import { LeaseInviteGuidance } from "./lease-guidance";
import { UnitsBackV4 } from "../v4/units-back";
import type { InviteBinding, StaffInviteData } from "../../server/b040-staff-ui";

export function StaffInvitePanel({ data, screen, opts = {}, roomInviteOn = false }: {
  data: StaffInviteData; screen: InviteScreen; origin?: string; opts?: InviteOptions; roomInviteOn?: boolean;
}) {
  const c = staffInviteCopy(data.locale), text = c.text;
  const bindings = data.bindings, count = bindings.length;
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const notice = opts.notice === "saved" ? c.saved : opts.notice === "removed" ? text("removed") : "";
  const base = data.roomId ? staffRoomInvitePath(data.roomId) : staffInvitePath(data.unitId), api = data.roomId ? staffRoomInviteApiPath(data.roomId) : staffInviteApiPath(data.unitId), tenants = `${base}/tenants`;
  const guidanceScreen = ["panel", "qr", "print", "rotate"].includes(screen);
  const guidance = <LeaseInviteGuidance locale={data.locale} leaseId={data.currentLeaseId} roomId={data.roomId ?? undefined} roomInviteOn={roomInviteOn} />;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget), body = new URLSearchParams();
    form.forEach((value, key) => { if (typeof value === "string") body.append(key, value); });
    setBusy(true); setError(false);
    try {
      const response = await fetch(api, { method: "POST", body, credentials: "same-origin", referrerPolicy: "no-referrer", headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error();
      const result = await response.json();
      location.assign(result.location);
    } catch { setError(true); setBusy(false); }
  }
  const link = (href: string, label: ReactNode, primary = false) => <a className={`si-button${primary ? " si-primary" : ""}`} href={href} rel="noreferrer">{label}</a>;
  const button = (label: string) => <button className="si-button si-primary" type="submit" disabled={busy}>{busy ? c.loading : label}</button>;
  const field = (name: string, value: string) => <input type="hidden" name={name} value={value} />;
  const form = (action: string, children: ReactNode) => <form method="post" action={api} onSubmit={submit}>{field("action", action)}{children}</form>;
  const meta = (b: InviteBinding) => text(b.method, { name: b.displayName, date: b.joinedAtLabel ?? b.joinedAt });
  const binding = bindings.find(b => b.id === opts.bindingId);
  const lease = data.leases.find(l => l.id === opts.leaseId);
  return <>
    <meta name="referrer" content="no-referrer" />
    <main className={`staff-invite si-${guidanceScreen ? "panel" : screen}`} data-screen={screen}>
      {(guidanceScreen || screen === "tenants") && <UnitsBackV4 locale={data.locale} />}
      {error && <div className="alert bad"><p role="alert" data-error-message>{c.error}</p><button className="si-button" type="button" onClick={() => location.reload()}>{c.reload}</button></div>}
      {notice && <p className="alert good" role="status" data-notice>{notice}</p>}
      {guidanceScreen && <>
        <h1>{text("title", { place: data.place })}</h1>
        {guidance}
        {count > 0 && <nav>{link(tenants, text("tenants"))}</nav>}
      </>}
      {screen === "tenants" && <>
        <h1>{data.place}</h1>
        {count ? <ul className="si-rows">{bindings.map(b => <li key={b.id}><div><strong>{b.name}</strong><p className="si-muted">{meta(b)}</p></div>{link(`${base}/remove/${b.id}`, text("remove"))}</li>)}</ul> : <p>{text("empty")}</p>}
        {guidance}<nav>{link(`${base}/lease`, text("leaseLink"))}</nav>
      </>}
      {screen === "remove" && (binding ? <><h1>{text("removeTitle")}</h1><p>{text("removeBody", { name: binding.name })}</p>{form("remove", <>{field("bindingId", binding.id)}{button(text("remove"))}</>)}{link(tenants, text("cancel"))}</> : <p role="alert">{c.error}</p>)}
      {screen === "lease" && <>
        <h1>{text("leaseTitle")}</h1><p>{data.place}</p>
        {!count ? <><h2>{text("noBound")}</h2>{guidance}</> : !opts.leaseId ? <nav>{data.leases.map(l => <span key={l.id}>{link(`${base}/lease/${l.id}`, l.label)}</span>)}{link(leaseWizardPath(data.roomId ?? undefined), text("leaseLink"))}</nav> : lease ? <>
          <p>{lease.label}</p><p>{text("leaseHelp")}</p>
          {form("include", <>{field("leaseId", lease.id)}<fieldset><legend className="sr-only">{text("leaseTitle")}</legend>{bindings.filter(b => b.pending).map(b => <label className="si-check" key={b.id}><input type="checkbox" name="bindingIds" value={b.id} /><span>{b.name}<small>{meta(b)}</small></span></label>)}</fieldset><p className="si-muted">{text("names")}</p>{button(text("save"))}</>)}
        </> : <p role="alert">{c.error}</p>}
        <nav>{link(tenants, text("skip"))}</nav>
      </>}
    </main>
  </>;
}
