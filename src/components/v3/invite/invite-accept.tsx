"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "../../../i18n";
import { inviteAcceptCopy } from "../../../i18n/lanes/brand-v3-invite-accept";
import { lineTenantCopy } from "../../../i18n/line-tenant";
import { LegalConsentCheckbox } from "../../consent-check";
import { agreePhoneInvite, createInviteHandoff, mintLineInvite, phoneOutsideLine, preparePhoneInvite, runLineInvite, startLineInvite, type HandoffAnchorState, type LegalVersions } from "../../line-invite-entry";
import { useT } from "../../locale";
import { useShownTerms } from "../../shown-terms";
import type { TermsRefusal } from "../../../lib/shown-terms";
import { PendingSubmit } from "../../pending-submit";

/** PLT-56-AC1/AC5: a failed first mint hides the LINE button (the card shows lineCopy.unavailable and the solid
 * 「用 Email 加入」); while a mint is in flight the anchor is busy. It is never left permanently disabled. */
export function lineHandoffUnavailable(state: Pick<HandoffAnchorState, "href" | "failed" | "needsRefresh">) {
  return !state.href && state.failed && !state.needsRefresh;
}

export function HandoffAnchor({ href, label, needsRefresh, onActivate, onTap }: {
  href: string | null; label: string; needsRefresh?: boolean;
  onActivate?: (href: string | null) => boolean; onTap?: () => void;
}) {
  function click(event: React.MouseEvent<HTMLAnchorElement>) {
    if (href && (onActivate?.(href) ?? true)) { onTap?.(); return; }
    event.preventDefault();
    if (!href && needsRefresh) onActivate?.(null);
  }
  function keyDown(event: React.KeyboardEvent<HTMLAnchorElement>) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onActivate?.(null);
    }
  }
  return <a className="inv-v3-btn pri" href={href ?? undefined}
    referrerPolicy={href?.startsWith("https://access.line.me/") ? "no-referrer" : undefined} aria-disabled={(!href && !needsRefresh) || undefined}
    aria-busy={(!href && !needsRefresh) || undefined} role={needsRefresh ? "button" : undefined} tabIndex={needsRefresh ? 0 : undefined}
    onClick={href || needsRefresh ? click : undefined} onKeyDown={needsRefresh ? keyDown : undefined}
    data-testid="invite-v3-line">{label}</a>;
}

function CardHandoff({ token, orgId, locale, onUnavailable, retry }: { retry: boolean; token: string; orgId: string; locale: Locale; onUnavailable?: (down: boolean) => void }) {
  const [handoff, setHandoff] = useState<HandoffAnchorState>({ href: null, failed: false });
  const failed = handoff.failed;
  const down = lineHandoffUnavailable(handoff);
  useEffect(() => { onUnavailable?.(down); }, [down, onUnavailable]);
  const controller = useRef<ReturnType<typeof createInviteHandoff> | null>(null);
  const copy = inviteAcceptCopy(locale), lineCopy = lineTenantCopy(locale);
  useEffect(() => {
    const phone = phoneOutsideLine(navigator.userAgent);
    controller.current ??= createInviteHandoff(() => phone ? preparePhoneInvite(token, retry) : mintLineInvite({ token, orgId }));
    return controller.current.connect(document, setHandoff);
  }, [orgId, token, retry]);
  return <>
    {down ? null : <HandoffAnchor href={handoff.href} needsRefresh={handoff.needsRefresh} label={copy.line}
      onActivate={href => controller.current?.activate(href) ?? false} />}
    {failed ? <p role="status" data-testid="invite-v3-line-failed">{handoff.paused ? lineCopy.paused : lineCopy.unavailable}</p> : null}
  </>;
}

/** PLT-76-AC11: the one card in the window LINE moved to. 「同意並加入」 is itself the link to LINE. It leads there only
 * once the server holds both ticks for exactly this link, and new boxes come with every new trip. */
function CardJoinHere({ token, from, shown, locale, onUnavailable, retry }: { token: string; from: string; shown: LegalVersions; retry: boolean; locale: Locale; onUnavailable: (down: boolean) => void }) {
  const [handoff, setHandoff] = useState<HandoffAnchorState>({ href: null, failed: false });
  const [line, setLine] = useState(false), [portal, setPortal] = useState(false);
  const [missing, setMissing] = useState(false), [refused, setRefused] = useState(false);
  const [kept, setKept] = useState<string | null>(null);
  const controller = useRef<ReturnType<typeof createInviteHandoff> | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve()), had = useRef(false), pressed = useRef<string | null>(null);
  const copy = inviteAcceptCopy(locale), lineCopy = lineTenantCopy(locale);
  const { href } = handoff, both = line && portal, down = lineHandoffUnavailable(handoff);
  const { terms, privacy } = shown;
  useEffect(() => { onUnavailable(down); }, [down, onUnavailable]);
  useEffect(() => {
    controller.current ??= createInviteHandoff(() => preparePhoneInvite(token, retry, from));
    return controller.current.connect(document, setHandoff);
  }, [token, from, retry]);
  // Ticks belong to one trip. A used or expired link takes them with it.
  useEffect(() => {
    if (!href && had.current) { setLine(false); setPortal(false); }
    had.current = !!href;
  }, [href]);
  const tell = useCallback((url: string, agreed: boolean) =>
    queue.current = queue.current.catch(() => {}).then(() => agreePhoneInvite(url, agreed, { terms, privacy })), [terms, privacy]);
  useEffect(() => {
    if (!href || !both) return;
    let live = true;
    tell(href, true).then(() => { if (live) { setKept(href); setRefused(false); } },
      () => { if (live) { setRefused(true); setLine(false); setPortal(false); } });
    return () => { live = false; setKept(null); };
  }, [href, both, tell]);
  function press(url: string | null) {
    if (url) {
      const goes = controller.current?.activate(url) ?? false;
      if (goes) pressed.current = url;
      return goes;
    }
    if (!both) setMissing(true);
    controller.current?.activate(null);
    return false;
  }
  const tick = (set: (on: boolean) => void, other: boolean) => (on: boolean) => {
    set(on);
    if (on && other) setMissing(false);
    // Only a person takes a tick back, and only before pressing: LINE may answer in a new tab that still needs both.
    if (!on && both && href && pressed.current !== href) tell(href, false).catch(() => {});
  };
  if (down) return <p role="status" data-testid="invite-v3-line-failed">{handoff.paused ? lineCopy.paused : lineCopy.unavailable}</p>;
  const go = both && kept === href ? href : null;
  return <>
    <div className="inv-v3-next" role="status">{lineCopy.joinHere}</div>
    <label className="radio" data-testid="invite-v3-line-consent-label">
      <input type="checkbox" checked={line} onChange={event => tick(setLine, portal)(event.target.checked)} data-testid="invite-v3-line-consent" />
      <span>{lineCopy.consent}</span>
    </label>
    <LegalConsentCheckbox shown={null} variant="portal" checked={portal} onChange={tick(setPortal, line)} showError={false}
      labelTestId="invite-v3-consent-label" inputTestId="invite-v3-consent" termsTestId="invite-v3-terms"
      privacyTestId="invite-v3-privacy" errorTestId="invite-v3-consent-error" />
    {missing && !both ? <p className="inv-v3-missing" role="alert" data-testid="invite-v3-consent-missing">{copy.agreeMissing}</p> : null}
    <HandoffAnchor href={go} needsRefresh={!go && (!both || handoff.needsRefresh)} label={copy.agree} onActivate={press} />
    {refused || handoff.failed ? <p role="status" data-testid="invite-v3-line-failed">{lineCopy.unavailable}</p> : null}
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
export function InviteAcceptV3({ shown, termsChanged = false, locale, token, action, lead, identity, signing = null, line, email, collectEmail, initialMode, error, lineReturn, lineIncomplete = false, lineAgain = false, joinHere }: {
  /** Checksums of the texts behind the links of the Email join. */
  shown: string;
  /** The page came back because its form didn't name the text it showed. */
  termsChanged?: boolean;
  /** PLT-76-AC11: show the one card, with the document versions its boxes point to. */
  joinHere?: LegalVersions;
  lineReturn?: string; lineIncomplete?: boolean; lineAgain?: boolean;
  locale: Locale; token: string; action: (formData: FormData) => Promise<TermsRefusal | unknown>;
  lead: string; identity: string | null;
  /** OWN-37-AC4: the invitation also asks for a signature. */
  signing?: { label: string; deadline: string; next: string } | null;
  line: { orgId: string; persona: "tenant" | "owner"; handoff?: boolean } | null;
  email: string; collectEmail: boolean; initialMode: InviteAcceptMode | null; error: string;
}) {
  const t = useT();
  const copy = inviteAcceptCopy(locale);
  const lineCopy = lineTenantCopy(locale);
  const [mode, setMode] = useState<InviteAcceptMode | null>(initialMode);
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [lineDown, setLineDown] = useState(false);
  const terms = useShownTerms(shown, useCallback(() => setAgreed(false), []),
    useCallback(() => window.location.assign(`${window.location.pathname}?mode=${mode ?? "create"}`), [mode]));
  async function joinWithLine() {
    if (!line) return;
    await runLineInvite(() => startLineInvite({ token, orgId: line.orgId, persona: line.persona }), setBusy, setFailed);
  }
  const head = <>
    <h2 className="inv-v3-lead" data-testid="invite-v3-lead">{lead}</h2>
    {identity ? <p className="inv-v3-kv" data-testid="invite-v3-identity"><span>{copy.identity}</span><b>{identity}</b></p> : null}
    {signing ? <><p className="inv-v3-kv" data-testid="invite-v3-sign-by"><span>{signing.label}</span><b>{signing.deadline}</b></p>
      <p data-testid="invite-v3-sign-next">{signing.next}</p></> : null}
  </>;
  if (!mode && line && lineReturn && joinHere) {
    return <div className="inv-v3-stack" data-testid="invite-v3-join-here">
      {head}
      <CardJoinHere key={lineReturn} token={token} from={lineReturn} shown={joinHere} retry={lineIncomplete} locale={locale} onUnavailable={setLineDown} />
      <button className={`inv-v3-btn ${lineDown ? "pri" : "txt"}`} type="button" onClick={() => setMode("create")} data-testid="invite-v3-email">{copy.email}</button>
    </div>;
  }
  if (!mode) {
    return <div className="inv-v3-stack">
      {head}
      {lineAgain ? (lineDown ? null : <div className="inv-v3-next" role="status">{lineCopy.again}</div>)
        : lineIncomplete ? <div className="inv-v3-alert" role="alert">{lineCopy.incomplete}</div> : null}
      {line?.handoff ? <CardHandoff retry={lineIncomplete} key={line.orgId + ":" + token + (lineReturn ?? "") + lineIncomplete} token={token} orgId={line.orgId} locale={locale} onUnavailable={setLineDown} /> : line ? <button className="inv-v3-btn pri" type="button" disabled={busy} onClick={joinWithLine} data-testid="invite-v3-line">{copy.line}</button> : null}
      {!line?.handoff && failed ? <p role="status" data-testid="invite-v3-line-failed">{lineCopy.unavailable}</p> : null}
      <button className={`inv-v3-btn ${line && !lineDown ? "sec" : "pri"}`} type="button" onClick={() => setMode("create")} data-testid="invite-v3-email">{copy.email}</button>
      <button className="inv-v3-btn txt" type="button" onClick={() => setMode("signin")} data-testid="invite-v3-existing">{copy.existing}</button>
    </div>;
  }
  const create = mode === "create";
  return <form ref={terms.ref} className="inv-v3-stack" action={async (formData) => { await terms.send(() => action(formData)); }} data-testid={`invite-v3-form-${mode}`}>
    {head}
    <input type="hidden" name="token" value={token} />
    {lineReturn ? <input type="hidden" name="lineReturn" value={lineReturn} /> : null}
    <input type="hidden" name="mode" value={mode} />
    {error && !terms.refusal ? <div className="inv-v3-alert" role="alert" data-testid="invite-v3-error">{error}</div> : null}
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
    {create ? <LegalConsentCheckbox shown={terms.shown} changed={terms.refusal?.change ?? (termsChanged ? "unknown" : undefined)}
      variant="portal" checked={agreed} onChange={setAgreed} showError={terms.reopened && !agreed}
      labelTestId="invite-v3-consent-label" inputTestId="invite-v3-consent" termsTestId="invite-v3-terms"
      privacyTestId="invite-v3-privacy" errorTestId="invite-v3-consent-error" /> : null}
    <PendingSubmit className="inv-v3-btn pri" idle={create ? copy.create : copy.signin} pending={t("i_portal_working")}
      testId="invite-v3-submit" disabled={create && !agreed} />
    {create
      ? <button className="inv-v3-btn txt" type="button" onClick={() => setMode("signin")} data-testid="invite-v3-existing">{copy.existing}</button>
      : <a className="inv-v3-link" href="/forgot" data-testid="invite-v3-forgot">{t("i_portal_forgot")}</a>}
  </form>;
}
