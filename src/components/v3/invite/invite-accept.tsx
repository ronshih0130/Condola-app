"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "../../../i18n";
import { inviteAcceptCopy } from "../../../i18n/lanes/brand-v3-invite-accept";
import { lineTenantCopy } from "../../../i18n/line-tenant";
import { joinEmailCopy, staffStop } from "../../../i18n/lanes/join-email-code";
import { LegalConsentCheckbox } from "../../consent-check";
import { agreePhoneInvite, createInviteHandoff, mintLineInvite, phoneOutsideLine, preparePhoneInvite, runLineInvite, startLineInvite, type HandoffAnchorState, type OtherTerms } from "../../line-invite-entry";
import { useT } from "../../locale";
import type { JoinAnswer } from "../../../lib/join-code";
import { JoinByEmail } from "./join-by-email";
import { useShownTerms } from "../../shown-terms";
import type { TermsRefusal } from "../../../lib/shown-terms";
import { PendingSubmit } from "../../pending-submit";

/** Brand 4.0 changes classes and the head of the card, nothing else: fields, ticks, buttons and what they do are one code. */
type Look = "v4" | undefined;
const LOOKS = {
  v3: { stack: "inv-v3-stack", pri: "inv-v3-btn pri", sec: "inv-v3-btn sec", txt: "inv-v3-btn txt", next: "inv-v3-next", alert: "inv-v3-alert",
    missing: "inv-v3-missing", field: "inv-v3-field", inp: "inv-v3-inp", link: "inv-v3-link", tick: "radio", help: undefined, status: undefined, note: "inv-v3-note", title: "inv-v3-lead" },
  v4: { stack: "b4-form", pri: "b4-btn pri wide", sec: "b4-btn wide", txt: "b4-lk", next: "b4-note", alert: "b4-err",
    missing: "b4-err", field: "b4-f", inp: "b4-inp", link: "b4-lk", tick: "b4-ck", help: "b4-help", status: "b4-note", note: "b4-help", title: "b4-h1" },
} as const;
const looks = (look: Look) => LOOKS[look ?? "v3"];
/** 4.0 puts text links in their own row. */
/** `solo`: the button inside is the main one now. The wrapper stays, so a focused button keeps its focus. */
const Links = ({ look, solo, children }: { look: Look; solo?: boolean; children: React.ReactNode }) => look ? <div className={solo ? undefined : "b4-row b4-gate-lks"}>{children}</div> : <>{children}</>;
const EmailButton = ({ look, className, onClick, children }: { look: Look; className: string; onClick: () => void; children: React.ReactNode }) =>
  <button className={look ? looks(look)[className.endsWith("sec") ? "sec" : "pri"] : className} type="button" onClick={onClick} data-testid="invite-v3-email">{children}</button>;

/** PLT-56-AC1/AC5: a failed first mint hides the LINE button (the card shows lineCopy.unavailable and the solid
 * 「用 Email 加入」); while a mint is in flight the anchor is busy. It is never left permanently disabled. */
export function lineHandoffUnavailable(state: Pick<HandoffAnchorState, "href" | "failed" | "needsRefresh">) {
  return !state.href && state.failed && !state.needsRefresh;
}

export function HandoffAnchor({ href, label, needsRefresh, onActivate, onTap, look }: {
  look?: Look; href: string | null; label: string; needsRefresh?: boolean;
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
  return <a className={looks(look).pri} href={href ?? undefined}
    referrerPolicy={href?.startsWith("https://access.line.me/") ? "no-referrer" : undefined} aria-disabled={(!href && !needsRefresh) || undefined}
    aria-busy={(!href && !needsRefresh) || undefined} role={needsRefresh ? "button" : undefined} tabIndex={needsRefresh ? 0 : undefined}
    onClick={href || needsRefresh ? click : undefined} onKeyDown={needsRefresh ? keyDown : undefined}
    data-testid="invite-v3-line">{label}</a>;
}

function CardHandoff({ token, orgId, locale, onUnavailable, retry, look }: { look: Look; retry: boolean; token: string; orgId: string; locale: Locale; onUnavailable?: (down: boolean) => void }) {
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
    {down ? null : <HandoffAnchor href={handoff.href} needsRefresh={handoff.needsRefresh} label={copy.line} look={look}
      onActivate={href => controller.current?.activate(href) ?? false} />}
    {failed ? <p className={looks(look).status} role="status" data-testid="invite-v3-line-failed">{handoff.paused ? lineCopy.paused : lineCopy.unavailable}</p> : null}
  </>;
}

/** PLT-76-AC11: the one card in the window LINE moved to. 「同意並加入」 is itself the link to LINE. It leads there only
 * once the server holds both ticks for exactly this link, and new boxes come with every new trip. */
function CardJoinHere({ token, from, shown: served, locale, onUnavailable, retry, look }: { look: Look; token: string; from: string; shown: string; retry: boolean; locale: Locale; onUnavailable: (down: boolean) => void }) {
  const [handoff, setHandoff] = useState<HandoffAnchorState>({ href: null, failed: false });
  const [line, setLine] = useState(false), [portal, setPortal] = useState(false);
  const [missing, setMissing] = useState(false), [refused, setRefused] = useState(false);
  const [kept, setKept] = useState<string | null>(null);
  // When the texts are other ones now, nothing was kept, and the next tick is about those.
  const [shown, setShown] = useState(served), [changed, setChanged] = useState<OtherTerms["change"]>();
  const controller = useRef<ReturnType<typeof createInviteHandoff> | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve()), had = useRef(false), pressed = useRef<string | null>(null);
  const copy = inviteAcceptCopy(locale), lineCopy = lineTenantCopy(locale);
  const { href } = handoff, both = line && portal, down = lineHandoffUnavailable(handoff);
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
  const tell = useCallback((url: string, agreed: boolean) => {
    const answer = queue.current.catch(() => {}).then(() => agreePhoneInvite(url, agreed, shown));
    queue.current = answer;
    return answer;
  }, [shown]);
  useEffect(() => {
    if (!href || !both) return;
    let live = true;
    tell(href, true).then((terms) => {
      if (!live) return;
      setRefused(false);
      setChanged(terms?.change);
      if (terms) { setShown(terms.shown); setPortal(false); } else setKept(href);
    },
      () => { if (live) { setRefused(true); setChanged(undefined); setLine(false); setPortal(false); } });
    return () => { live = false; setKept(null); };
  }, [href, both, tell]);
  function press(url: string | null) {
    if (url) {
      const goes = controller.current?.activate(url) ?? false;
      if (goes) pressed.current = url;
      return goes;
    }
    // Only the newest sentence.
    if (!both) { setMissing(true); setChanged(undefined); }
    controller.current?.activate(null);
    return false;
  }
  const tick = (set: (on: boolean) => void, other: boolean) => (on: boolean) => {
    set(on);
    if (on && other) setMissing(false);
    // Only a person takes a tick back, and only before pressing: LINE may answer in a new tab that still needs both.
    if (!on && both && href && pressed.current !== href) tell(href, false).catch(() => {});
  };
  const css = looks(look);
  if (down) return <p className={css.status} role="status" data-testid="invite-v3-line-failed">{handoff.paused ? lineCopy.paused : lineCopy.unavailable}</p>;
  const go = both && kept === href ? href : null;
  return <>
    <div className={css.next} role="status">{lineCopy.joinHere}</div>
    <label className={css.tick} data-testid="invite-v3-line-consent-label">
      <input type="checkbox" checked={line} onChange={event => tick(setLine, portal)(event.target.checked)} data-testid="invite-v3-line-consent" />
      <span>{lineCopy.consent}</span>
    </label>
    <LegalConsentCheckbox shown={null} changed={changed} variant="portal" checked={portal} onChange={tick(setPortal, line)} showError={false} look={look}
      labelTestId="invite-v3-consent-label" inputTestId="invite-v3-consent" termsTestId="invite-v3-terms"
      privacyTestId="invite-v3-privacy" errorTestId="invite-v3-consent-error" />
    {missing && !both ? <p className={css.missing} role="alert" data-testid="invite-v3-consent-missing">{copy.agreeMissing}</p> : null}
    <HandoffAnchor href={go} needsRefresh={!go && (!both || handoff.needsRefresh)} label={copy.agree} onActivate={press} look={look} />
    {refused || handoff.failed ? <p className={css.status} role="status" data-testid="invite-v3-line-failed">{lineCopy.unavailable}</p> : null}
  </>;
}

export type InviteAcceptMode = "create" | "signin";

/**
 * B-005 S1 — the ready card of R14-ACCEPT with the Round 17 states:
 * - PLT-56-AC1: 「用 LINE 加入」 (solid) when the org has a LINE invite entry, 「用 Email 加入」, the multi-login line,
 *   「已有帳號？登入後加入」; no 「用手機加入」 (Ron PR-070 OQ-2).
 * - PLT-56-AC5: no LINE entry → 「用 Email 加入」 is the solid button; nothing else changes.
 * - PLT-56-AC6: both options expand in the same card (no page change, no /login?next= hop) and post to
 *   actionAcceptInviteV3. A new account gets a code by mail first (PLT-81, JoinByEmail).
 * The token is rendered only in the form's hidden input and handed to the LINE helper in a POST body.
 */
export function InviteAcceptV3({ shown, termsChanged = false, locale, token, action, lead, identity, signing = null, line, email, collectEmail, initialMode, error, lineReturn, lineIncomplete = false, lineAgain = false, joinHere, look, joinTitle, company, held = null, kind = "tenant" }: {
  company: string;
  kind?: "tenant" | "owner";
  /** PLT-81-AC9: the page was loaded again while a code is on its way. */
  held?: JoinAnswer | null;
  /** Checksums of the texts behind the links, in the Email join and on the one card. */
  shown: string;
  /** The page came back because its form didn't name the text it showed. */
  termsChanged?: boolean;
  /** Brand 4.0 (wave1 `accept*`). `joinTitle` heads the Email form, where the lead is no longer the question. */
  look?: Look; joinTitle?: string;
  /** PLT-76-AC11: show the one card. */
  joinHere?: boolean;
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
  const [mode, setMode] = useState<InviteAcceptMode | null>(held ? "create" : initialMode);
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [lineDown, setLineDown] = useState(false);
  const terms = useShownTerms(shown, useCallback(() => setAgreed(false), []),
    useCallback(() => window.location.assign(`${window.location.pathname}?mode=${mode ?? "create"}`), [mode]));
  async function joinWithLine() {
    if (!line) return;
    await runLineInvite(() => startLineInvite({ token, orgId: line.orgId, persona: line.persona }), setBusy, setFailed);
  }
  const css = looks(look);
  // PLT-76-AC13: what a colleague's account reads. `error` is the same after its password.
  const stop = staffStop(locale, kind, collectEmail, company);
  // The box is a new one when the form comes back.
  const signIn = () => { setAgreed(false); setMode("signin"); };
  const facts = look ? identity ? <dl className="b4-facts"><div data-testid="invite-v3-identity"><dt>{copy.identity}</dt><dd>{identity}</dd></div></dl> : null
    : identity ? <p className="inv-v3-kv" data-testid="invite-v3-identity"><span>{copy.identity}</span><b>{identity}</b></p> : null;
  const head = look ? <>
    <h1 className="b4-h1" data-testid="invite-v3-lead">{mode && joinTitle ? joinTitle : lead}</h1>
    {identity || signing ? <dl className="b4-facts">
      {identity ? <div data-testid="invite-v3-identity"><dt>{copy.identity}</dt><dd>{identity}</dd></div> : null}
      {signing ? <div data-testid="invite-v3-sign-by"><dt>{signing.label}</dt><dd>{signing.deadline}</dd></div> : null}
    </dl> : null}
    {signing ? <p data-testid="invite-v3-sign-next">{signing.next}</p> : null}
  </> : <>
    <h2 className="inv-v3-lead" data-testid="invite-v3-lead">{lead}</h2>
    {facts}
    {signing ? <><p className="inv-v3-kv" data-testid="invite-v3-sign-by"><span>{signing.label}</span><b>{signing.deadline}</b></p>
      <p data-testid="invite-v3-sign-next">{signing.next}</p></> : null}
  </>;
  if (!mode && line && lineReturn && joinHere) {
    return <div className={css.stack} data-testid="invite-v3-join-here">
      {head}
      <CardJoinHere key={lineReturn} token={token} from={lineReturn} shown={shown} retry={lineIncomplete} locale={locale} onUnavailable={setLineDown} look={look} />
      <Links look={look} solo={lineDown}><button className={lineDown ? css.pri : css.txt} type="button" onClick={() => setMode("create")} data-testid="invite-v3-email">{copy.email}</button></Links>
    </div>;
  }
  const lineButton = line?.handoff ? <CardHandoff look={look} retry={lineIncomplete} key={line.orgId + ":" + token + (lineReturn ?? "") + lineIncomplete} token={token} orgId={line.orgId} locale={locale} onUnavailable={setLineDown} />
    : line ? <button className={css.pri} type="button" disabled={busy} onClick={joinWithLine} data-testid="invite-v3-line">{copy.line}</button> : null;
  // PLT-81: one answer for the buttons and for the sentences that name LINE. The page has asked the company's join setting (lineInviteEntry).
  const offersLine = !!line && !lineDown;
  const lineFailed = !line?.handoff && failed ? <p className={css.status} role="status" data-testid="invite-v3-line-failed">{lineCopy.unavailable}</p> : null;
  if (!mode) {
    return <div className={css.stack}>
      {head}
      {lineAgain ? (!offersLine ? null : <div className={css.next} role="status">{lineCopy.again}</div>)
        : lineIncomplete ? <div className={css.alert} role="alert">{lineCopy.incomplete}</div> : null}
      {lineButton}
      {lineFailed}
      <EmailButton look={look} className={`inv-v3-btn ${offersLine ? "sec" : "pri"}`} onClick={() => setMode("create")}>{copy.email}</EmailButton>
      <Links look={look}><button className={css.txt} type="button" onClick={signIn} data-testid="invite-v3-existing">{copy.existing}</button></Links>
    </div>;
  }
  if (mode === "create") {
    return <JoinByEmail terms={terms} css={{ ...css, error: look ? css.alert : css.missing }} look={look} title={look ? "h1" : "h2"} locale={locale} company={company} token={token} lineReturn={lineReturn}
      email={email} collectEmail={collectEmail} held={held} error={error} termsChanged={termsChanged} agreed={agreed} onAgreed={setAgreed} head={head} facts={facts}
      action={action} onSignIn={signIn} existing={copy.existing} signIn={copy.signin} lineButton={<>{lineButton}{lineFailed}</>} offersLine={offersLine} staffStop={stop} />;
  }
  return <form ref={terms.ref} className={css.stack} action={async (formData) => { await terms.send(() => action(formData)); }} data-testid="invite-v3-form-signin">
    {head}
    <input type="hidden" name="token" value={token} />
    {lineReturn ? <input type="hidden" name="lineReturn" value={lineReturn} /> : null}
    <input type="hidden" name="mode" value="signin" />
    {error ? <div className={css.alert} role="alert" data-testid="invite-v3-error">{error}</div> : null}
    {error && error === stop && collectEmail ? <button className={css.sec} type="button" onClick={() => window.location.assign(`${window.location.pathname}?mode=create`)}
      data-testid="join-change-email">{joinEmailCopy(locale).useOther}</button> : null}
    <label className={css.field}>
      <span>{t("i_portal_login_email")}</span>
      {collectEmail
        ? <input className={css.inp} name="email" type="email" defaultValue="" autoComplete="email" required data-testid="invite-v3-email-input" />
        : <input className={css.inp} name="email" type="email" value={email} readOnly autoComplete="off" data-testid="invite-v3-email-input" />}
    </label>
    <label className={css.field}>
      <span>{t("i_password")}</span>
      <input className={css.inp} name="password" type="password" required autoComplete="current-password" data-testid="invite-v3-password" />
    </label>
    <PendingSubmit className={css.pri} idle={copy.signin} pending={t("i_portal_working")} testId="invite-v3-submit" />
    <Links look={look}><a className={css.link} href="/forgot" data-testid="invite-v3-forgot">{look ? t("i_forgot") : t("i_portal_forgot")}</a></Links>
  </form>;
}
