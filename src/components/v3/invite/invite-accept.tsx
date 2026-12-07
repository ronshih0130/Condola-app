"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../../i18n";
import { inviteAcceptCopy } from "../../../i18n/lanes/brand-v3-invite-accept";
import { caseShareCopy } from "../../../i18n/lanes/brand-v3-case-share";
import { lineTenantCopy } from "../../../i18n/line-tenant";
import { LegalConsentCheckbox } from "../../consent-check";
import { bootstrapLineInvite, runLineInvite, startLineInvite } from "../../line-invite-entry";
import { useT } from "../../locale";
import { PendingSubmit } from "../../pending-submit";

/** Native submit starts the timer; navigation permanently cancels this attempt. */
export function scheduleHandoffFallback(show: () => void, visibility = () => document.visibilityState,
  schedule = setTimeout, cancel = clearTimeout, page: Pick<Window, "addEventListener" | "removeEventListener"> = window) {
  let hidden = false;
  const navigating = () => { hidden = true; cancel(timer); };
  const timer = schedule(() => {
    if (!hidden && visibility() === "visible") show();
  }, 1500);
  page.addEventListener("beforeunload", navigating, { once: true });
  page.addEventListener("pagehide", navigating, { once: true });
  return () => {
    navigating();
    page.removeEventListener("beforeunload", navigating);
    page.removeEventListener("pagehide", navigating);
  };
}
export function invitePageUrl(location: Pick<Location, "origin" | "pathname"> = window.location) {
  // Copy only the current invite address, never a response Location or handoff query.
  return /^\/accept\/[\w-]{43}$/.test(location.pathname) ? location.origin + location.pathname : null;
}
export async function copyInvitePage(location: Pick<Location, "origin" | "pathname"> = window.location, write = (text: string) => navigator.clipboard.writeText(text)) {
  const url = invitePageUrl(location);
  if (!url) return false;
  try { await write(url); return true; } catch { return false; }
}

export function HandoffStartForm({ token, csrf, label, onSubmit }: {
  token: string; csrf: string | null; label: string; onSubmit?: () => void;
}) {
  return <form method="post" action="/api/line/handoff/start" onSubmit={onSubmit}>
    <input type="hidden" name="inviteToken" value={token} />
    <input type="hidden" name="csrf" value={csrf ?? ""} />
    <button className="inv-v3-btn pri" type="submit" disabled={!csrf} data-testid="invite-v3-line">{label}</button>
  </form>;
}

function CardHandoff({ token, orgId, locale, lineFailed }: { token: string; orgId: string; locale: Locale; lineFailed: boolean }) {
  const [csrf, setCsrf] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [fallback, setFallback] = useState(false), [copied, setCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState<string | null>(null);
  const fallbackId = useId();
  const copyField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (manualCopy) { copyField.current?.focus(); copyField.current?.select(); }
  }, [manualCopy]);
  const bootstrap = useRef<{ orgId: string; promise: Promise<string> } | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  const copy = inviteAcceptCopy(locale), lineCopy = lineTenantCopy(locale), shareCopy = caseShareCopy(locale);
  useEffect(() => {
    let active = true;
    if (bootstrap.current?.orgId !== orgId) bootstrap.current = { orgId, promise: bootstrapLineInvite({ orgId }) };
    bootstrap.current.promise.then(value => { if (active) setCsrf(value); }, () => { if (active) setFailed(true); });
    return () => { active = false; cleanup.current?.(); };
  }, [orgId]);
  function submitted() {
    setFallback(false); setCopied(false); setManualCopy(null);
    cleanup.current?.();
    cleanup.current = scheduleHandoffFallback(() => setFallback(true));
  }
  async function copyPage() {
    const success = await copyInvitePage();
    setCopied(success);
    setManualCopy(success ? null : invitePageUrl());
    if (!success) { copyField.current?.focus(); copyField.current?.select(); }
  }
  return <>
    <HandoffStartForm token={token} csrf={csrf} label={copy.line} onSubmit={submitted} />
    {fallback ? <div role="status"><p id={fallbackId}>{lineCopy.handoffFallback}</p><button type="button" className="inv-v3-btn sec" onClick={copyPage}>{copied ? shareCopy.copied : shareCopy.copy}</button>{manualCopy ? <input ref={copyField} className="inv-v3-inp" type="text" readOnly value={manualCopy} aria-labelledby={fallbackId} /> : null}</div> : null}
    {failed || lineFailed ? <p role="status" data-testid="invite-v3-line-failed">{lineCopy.unavailable}</p> : null}
  </>;
}

export type InviteAcceptMode = "create" | "signin";

/**
 * B-005 S1 — the ready card of R14-ACCEPT with the Round 17 states:
 * - PLT-56-AC1: 「用 LINE 加入」 (solid) when the org has a LINE invite entry, 「用 Email 加入」, the multi-login line,
 *   「已有帳號？登入後加入」; no 「用手機加入」 (Ron PR-070 OQ-2).
 * - PLT-56-AC5: no LINE entry → 「用 Email 加入」 is the solid button; nothing else changes.
 * - PLT-56-AC6: both options expand in the same card (no page change, no /login?next= hop) and post to
 *   actionAcceptInviteV3. Labels, hints and errors are today's approved portal-accept keys.
 * The token is rendered only in the form's hidden input and handed to the LINE helper in a POST body.
 */
export function InviteAcceptV3({ locale, token, action, lead, identity, line, email, collectEmail, initialMode, error, lineFailed = false }: {
  locale: Locale; token: string; action: (formData: FormData) => unknown | Promise<unknown>;
  lead: string; identity: string | null;
  line: { orgId: string; persona: "tenant" | "owner"; handoff?: boolean } | null;
  email: string; collectEmail: boolean; initialMode: InviteAcceptMode | null; error: string; lineFailed?: boolean;
}) {
  const t = useT();
  const copy = inviteAcceptCopy(locale);
  const lineCopy = lineTenantCopy(locale);
  const [mode, setMode] = useState<InviteAcceptMode | null>(initialMode);
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const [agreed, setAgreed] = useState(false);
  async function joinWithLine() {
    if (!line) return;
    await runLineInvite(() => startLineInvite({ token, orgId: line.orgId, persona: line.persona }), setBusy, setFailed);
  }
  const head = <>
    <h2 className="inv-v3-lead" data-testid="invite-v3-lead">{lead}</h2>
    {identity ? <p className="inv-v3-kv" data-testid="invite-v3-identity"><span>{copy.identity}</span><b>{identity}</b></p> : null}
  </>;
  if (!mode) {
    return <div className="inv-v3-stack">
      {head}
      {line?.handoff ? <CardHandoff key={line.orgId} token={token} orgId={line.orgId} locale={locale} lineFailed={lineFailed} /> : line ? <button className="inv-v3-btn pri" type="button" disabled={busy} onClick={joinWithLine} data-testid="invite-v3-line">{copy.line}</button> : null}
      {!line?.handoff && failed ? <p role="status" data-testid="invite-v3-line-failed">{lineCopy.unavailable}</p> : null}
      <button className={`inv-v3-btn ${line ? "sec" : "pri"}`} type="button" onClick={() => setMode("create")} data-testid="invite-v3-email">{copy.email}</button>
      <p className="inv-v3-note" data-testid="invite-v3-multi">{copy.multi}</p>
      <button className="inv-v3-btn txt" type="button" onClick={() => setMode("signin")} data-testid="invite-v3-existing">{copy.existing}</button>
    </div>;
  }
  const create = mode === "create";
  return <form className="inv-v3-stack" action={async (formData) => { await action(formData); }} data-testid={`invite-v3-form-${mode}`}>
    {head}
    <input type="hidden" name="token" value={token} />
    <input type="hidden" name="mode" value={mode} />
    {error ? <div className="inv-v3-alert" role="alert" data-testid="invite-v3-error">{error}</div> : null}
    <label className="inv-v3-field">
      <span>{t("i_portal_login_email")}</span>
      {collectEmail
        ? <input className="inv-v3-inp" name="email" type="email" defaultValue="" autoComplete="email" required data-testid="invite-v3-email-input" />
        : <input className="inv-v3-inp" name="email" type="email" value={email} readOnly autoComplete="off" data-testid="invite-v3-email-input" />}
      {collectEmail ? <small>{t("i_portal_choose_email")}</small> : null}
    </label>
    <label className="inv-v3-field">
      <span>{t("i_password")}</span>
      <input className="inv-v3-inp" name="password" type="password" required autoComplete={create ? "new-password" : "current-password"} data-testid="invite-v3-password" />
      <small>{t("i_portal_password_help")}</small>
    </label>
    {create ? <label className="inv-v3-field">
      <span>{t("i_password_confirm")}</span>
      <input className="inv-v3-inp" name="confirm" type="password" required autoComplete="new-password" data-testid="invite-v3-confirm" />
    </label> : null}
    {create ? <LegalConsentCheckbox variant="portal" checked={agreed} onChange={setAgreed} showError={false}
      labelTestId="invite-v3-consent-label" inputTestId="invite-v3-consent" termsTestId="invite-v3-terms"
      privacyTestId="invite-v3-privacy" errorTestId="invite-v3-consent-error" /> : null}
    <PendingSubmit className="inv-v3-btn pri" idle={create ? copy.create : copy.signin} pending={t("i_portal_working")}
      testId="invite-v3-submit" disabled={create && !agreed} />
    {create
      ? <button className="inv-v3-btn txt" type="button" onClick={() => setMode("signin")} data-testid="invite-v3-existing">{copy.existing}</button>
      : <a className="inv-v3-link" href="/forgot" data-testid="invite-v3-forgot">{t("i_portal_forgot")}</a>}
  </form>;
}
