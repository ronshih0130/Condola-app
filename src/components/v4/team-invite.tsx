"use client";

import React, { useState, type ReactNode } from "react";
import Link from "@/components/link";
import { useLocale, useT } from "@/components/locale";
import { TeamInviteForm, type TeamInviteDrawing } from "@/components/team-invite-form";
import { TeamInviteLinkButton, type TeamInviteLink } from "@/components/team-invite-link-button";
import { brandV3TeamCopy, fill } from "@/i18n/lanes/brand-v3-r5-team";
import { inviteCardCopy } from "@/i18n/lanes/brand-v3-invite-card";
import { brandV4TeamCopy } from "@/i18n/lanes/brand-v4-team";
import { startPortalCopy } from "@/lib/portal-copy";
import { actionInvite, actionResendInvite } from "@/server/auth-actions";
import { SheetV4 } from "./sheet";
import { RoleChoicesV4, roleNameV4 } from "./team-role";

const TEAM = "/m/team";
export type TeamPersonFacts = { name: string; email: string; role: string };

/** The finished link: it is never shown before someone asks for it. */
function LinkReady({ link, who, copiedBefore = false, mailed = false }: { link: TeamInviteLink; who: TeamPersonFacts; copiedBefore?: boolean; mailed?: boolean }) {
  const t = useT(), locale = useLocale(), v = brandV4TeamCopy(locale), [shown, setShown] = useState(false), [copied, setCopied] = useState(copiedBefore), [failed, setFailed] = useState(false);
  async function copy() { const result = await startPortalCopy(Promise.resolve(link.url), navigator.clipboard ?? {}); setCopied(result.ok); setFailed(!result.ok); }
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(link.expiresAt)).replaceAll("-", "/");
  return <div className="b4-form">{mailed ? null : <p className="b4-say" role="status" data-testid="team-invite-ready">{brandV3TeamCopy(locale).linkReady}</p>}
    <dl className="b4-facts">{who.name && who.name !== link.email ? <div><dt>{t("i_name")}</dt><dd>{who.name}</dd></div> : null}<div><dt>Email</dt><dd>{link.email}</dd></div><div><dt>{t("i_role_label")}</dt><dd>{roleNameV4(locale, who.role)}</dd></div></dl>
    <button type="button" className="b4-btn pri wide" aria-live="polite" onClick={() => void copy()}>{copied ? v.copied : t("i_team_invite_copy")}</button>
    {failed ? <p className="b4-err" role="alert">{t("i_team_invite_copy_failed")}</p> : null}
    <p className="b4-m">{fill(v.linkTerms, { d: day })}</p>
    {shown ? <input className="b4-inp" readOnly aria-label={t("i_team_invite_copy")} value={link.url} autoComplete="off" spellCheck={false} onFocus={event => event.target.select()} />
      : <button type="button" className="b4-lk" onClick={() => setShown(true)}>{t("i_team_invite_reveal")}</button>}</div>;
}

export const TeamInviteFormV4 = ({ linkOnly }: { linkOnly: boolean }) => <TeamInviteForm linkOnly={linkOnly} rowLinks draw={view => <TeamInviteV4 view={view} />} />;
/** 「新增同事」. The fields stay filled when the answer is a problem. */
export function TeamInviteV4({ view: s }: { view: TeamInviteDrawing }) {
  const t = useT(), locale = useLocale(), sheet = (children: ReactNode) => <SheetV4 title={t("s_f320582")} close={brandV3TeamCopy(locale).close} back={TEAM}>{children}</SheetV4>;
  if (s.link && s.who) return sheet(<LinkReady link={s.link} who={s.who} mailed={!s.linkOnly} />);
  return sheet(<form className="b4-form" onSubmit={s.submit}><InviteFields linkOnly={s.linkOnly} busy={s.busy} error={s.error && !s.onEmail && !s.open ? s.error : ""} emailError={s.onEmail ? s.error : ""}
    open={s.open ? <div className="b4-note" role="alert"><p>{s.open.email}{brandV4TeamCopy(locale).separator}{brandV3TeamCopy(locale).statusInvited}</p><Link className="b4-lk" href={`${TEAM}?who=${encodeURIComponent(s.open.id)}&link=1`} scroll={false} data-testid="team-invite-open">{brandV3TeamCopy(locale).resend}</Link></div> : null} /></form>);
}
function InviteFields({ linkOnly, busy = false, error = "", emailError = "", open = null }: { linkOnly: boolean; busy?: boolean; error?: string; emailError?: string; open?: ReactNode }) {
  const t = useT(), locale = useLocale(), words = linkOnly ? brandV3TeamCopy(locale) : null;
  return <>{error ? <p className="b4-note danger" role="alert">{error}</p> : null}
    <div><label className="b4-f">{words?.linkEmail ?? t("i_invite_email")}<input className="b4-inp" name="email" type="email" required autoComplete="off" data-testid="invite-email" placeholder={t("i_ph_email")} aria-invalid={Boolean(emailError) || undefined} aria-describedby={emailError ? "b4-team-email" : undefined} /></label>
      {emailError ? <p id="b4-team-email" className="b4-err" role="alert">{emailError}</p> : null}</div>
    {open}<label className="b4-f">{t("i_name")}<input className="b4-inp" name="name" autoComplete="off" data-testid="invite-name" /></label>
    <RoleChoicesV4 locale={locale} />
    {words ? <p>{words.linkNote}</p> : null}
    <button type="submit" className="b4-btn pri wide" disabled={busy} aria-busy={busy || undefined}>{words?.linkCreate ?? t("s_1af94ab")}</button>
    <p className="b4-help">{t("i_role_hint")}</p></>;
}
/** A practice company sends today's plain form; a closed gate has no form (as today). */
export function TeamInvitePlainV4({ closed, linkOnly }: { closed: boolean; linkOnly: boolean }) {
  const t = useT(), locale = useLocale();
  return <SheetV4 title={t("s_f320582")} close={brandV3TeamCopy(locale).close} back={TEAM}>{closed ? <p data-testid="team-invite-closed">{t("i_team_invites_soon")}</p>
    : <form className="b4-form" action={actionInvite}><InviteFields linkOnly={linkOnly} /></form>}</SheetV4>;
}

export const TeamRelinkFormV4 = ({ invitationId, legacy, who }: { invitationId: string; legacy: boolean; who: TeamPersonFacts }) => <TeamInviteLinkButton invitationId={invitationId} draw={view => <TeamRelinkV4 view={{ ...view, who, legacyId: legacy ? invitationId : null }} />} />;
export type TeamRelinkViewV4 = { issue: () => void; busy: boolean; error: string; link: TeamInviteLink | null; copied: boolean; who: TeamPersonFacts; legacyId: string | null };
/** 「重新產生連結」: first what happens to the old one, then the new one. */
export function TeamRelinkV4({ view: s }: { view: TeamRelinkViewV4 }) {
  const locale = useLocale(), t = useT(), c = inviteCardCopy(locale), team = brandV3TeamCopy(locale);
  if (s.link) return <SheetV4 title={t("s_f320582")} close={team.close} back={TEAM}><LinkReady link={s.link} who={s.who} copiedBefore={s.copied} />{s.error ? <p className="b4-err" role="alert">{s.error}</p> : null}</SheetV4>;
  return <SheetV4 title={c.dialogTitle} close={team.close} back={TEAM}><p>{c.dialogBody}</p>
    <dl className="b4-facts"><div><dt>{team.colName}</dt><dd>{s.who.name}</dd></div>{s.who.email ? <div><dt>Email</dt><dd>{s.who.email}</dd></div> : null}</dl>
    {s.error ? <p className="b4-err" role="alert">{s.error}</p> : null}
    <div className="b4-acts">{s.legacyId ? <form action={actionResendInvite}><input type="hidden" name="invitationId" value={s.legacyId} /><button type="submit" className="b4-btn pri wide">{c.confirm}</button></form>
      : <button type="button" className="b4-btn pri wide" disabled={s.busy} aria-busy={s.busy || undefined} onClick={s.issue} data-testid="team-relink">{c.confirm}</button>}
      <Link className="b4-lk" href={TEAM} scroll={false}>{c.cancel}</Link></div></SheetV4>;
}
