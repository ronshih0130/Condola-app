"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { errorText } from "@/i18n/errors";
import { inviteCardCopy } from "@/i18n/lanes/brand-v3-invite-card";
import { startPortalCopy } from "@/lib/portal-copy";
import { actionIssueTeamInviteLink, actionResendInvite } from "@/server/auth-actions";
import { useLocale, useT } from "./locale";

export type TeamInviteLink = { url: string; expiresAt: string; email: string };

export function TeamInviteLinkDisplay({ link, initiallyCopied = false }: {
  link: TeamInviteLink;
  initiallyCopied?: boolean;
}) {
  const t = useT();
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(initiallyCopied);
  const [failed, setFailed] = useState(false);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    setRevealed(false);
    setCopied(initiallyCopied);
    setFailed(false);
    return () => { active.current = false; };
  }, [link, initiallyCopied]);

  async function copy() {
    const result = await startPortalCopy(Promise.resolve(link.url), navigator.clipboard ?? {});
    if (!active.current) return;
    setCopied(result.ok);
    setFailed(!result.ok);
  }

  return (
    <div className="col">
      <span className="small">{link.email}</span>
      <input
        className="inp"
        readOnly
        aria-label={t("i_team_invite_copy")}
        value={revealed ? link.url : "…/join#••••"}
        autoComplete="off"
        spellCheck={false}
      />
      <div>
        <button className="btn sm" type="button" onClick={() => void copy()}>{t("i_team_invite_copy")}</button>
        <button className="btn sm" type="button" onClick={() => setRevealed(true)}>{t("i_team_invite_reveal")}</button>
      </div>
      {copied ? <p className="small" role="status">{t("i_team_invite_copied", {
        d: new Date(link.expiresAt).toLocaleDateString(undefined, { timeZone: "Asia/Taipei" }),
      })}</p> : null}
      {failed ? <p className="small" role="alert">{t("i_team_invite_copy_failed")}</p> : null}
    </div>
  );
}

/** `label` / `buttonClassName` let the brand_v3 team page (R5-TEAM) draw this as the text action 「重新產生連結」;
 * without them it renders exactly as before. The issuing path and its gates are unchanged. */
export function TeamInviteLinkButton({ invitationId, label, buttonClassName = "btn sm", legacy = false, draw }: { invitationId: string; label?: string; buttonClassName?: string; legacy?: boolean; /** Brand 4.0 (v4/team-invite.tsx) draws the same request itself. */ draw?: (view: { issue: () => void; busy: boolean; error: string; link: TeamInviteLink | null; copied: boolean }) => ReactNode }) {
  const t = useT();
  const c = inviteCardCopy(useLocale());
  const pathname = usePathname();
  const [link, setLink] = useState<TeamInviteLink | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  function closeDialog() {
    dialog.current?.close();
    trigger.current?.focus();
  }

  function confirmRegeneration() {
    closeDialog();
    void issue();
  }

  useEffect(() => {
    generation.current += 1;
    setLink(null);
    setCopied(false);
    setBusy(false);
    setError("");
    function clear() {
      generation.current += 1;
      setLink(null);
    }
    window.addEventListener("pagehide", clear);
    return () => {
      generation.current += 1;
      window.removeEventListener("pagehide", clear);
    };
  }, [pathname, invitationId]);

  async function issue() {
    if (busy) return;
    const current = ++generation.current;
    setBusy(true);
    setLink(null);
    setCopied(false);
    setError("");
    let resolveLink: (url: string) => void = () => {};
    let rejectLink: (error: unknown) => void = () => {};
    const pending = new Promise<string>((resolve, reject) => {
      resolveLink = resolve;
      rejectLink = reject;
    });
    const copying = startPortalCopy(pending, navigator.clipboard ?? {});
    try {
      const result = await actionIssueTeamInviteLink({ invitationId });
      if (current !== generation.current) {
        rejectLink(new Error("stale"));
        await copying;
        return;
      }
      if (!result.ok) {
        rejectLink(new Error("issue"));
        await copying;
        if (current === generation.current) setError(errorText(t, result.error));
        return;
      }
      resolveLink(result.url);
      const clipboard = await copying;
      if (current !== generation.current) return;
      setLink({ url: result.url, expiresAt: result.expiresAt, email: result.email });
      setCopied(clipboard.ok);
      if (!clipboard.ok) setError(t("i_team_invite_copy_failed"));
    } catch {
      rejectLink(new Error("issue"));
      await copying.catch(() => undefined);
      if (current === generation.current) setError(t("i_generic"));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }

  if (draw) return draw({ issue: () => void issue(), busy, error, link, copied });

  return (
    <div className="col">
      <button ref={trigger} className={buttonClassName} type="button" disabled={busy} aria-busy={busy || undefined} onClick={() => label ? dialog.current?.showModal() : void issue()}>
        {label ?? t("i_team_invite_copy")}
      </button>
      {label && <dialog ref={dialog} className="v3-invite-dialog" aria-labelledby={`team-regen-${invitationId}`}
        onCancel={event => { event.preventDefault(); closeDialog(); }}>
        <h2 id={`team-regen-${invitationId}`}>{c.dialogTitle}</h2>
        <p>{c.dialogBody}</p>
        <div className="v3-invite-dialog-actions">
          <button type="button" className="btn txt" onClick={closeDialog}>{c.cancel}</button>
          {legacy ? <form action={actionResendInvite}>
            <input type="hidden" name="invitationId" value={invitationId} />
            <button type="submit" className="btn pri" onClick={closeDialog}>{c.confirm}</button>
          </form> : <button type="button" className="btn pri" onClick={confirmRegeneration}>{c.confirm}</button>}
        </div>
      </dialog>}
      <p className="small muted">{label ? c.regenLine : t("i_team_invite_rotates")}</p>
      {error ? <p className="small" role="alert">{error}</p> : null}
      {link ? <TeamInviteLinkDisplay link={link} initiallyCopied={copied} /> : null}
    </div>
  );
}
