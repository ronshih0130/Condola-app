"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { errorText } from "@/i18n/errors";
import { actionCreateTeamInviteLink } from "@/server/auth-actions";
import { brandV3TeamCopy } from "@/i18n/lanes/brand-v3-r5-team";
import { useLocale, useT } from "./locale";
import { teamInviteRowHref } from "./v3/m/settings/team-focus-state";
import { TeamInviteLinkDisplay, type TeamInviteLink } from "./team-invite-link-button";

export type TeamInviteDrawing = { submit: (event: FormEvent<HTMLFormElement>) => void; busy: boolean; error: string; /** The error is about the Email. */ onEmail: boolean; open: { id: string; email: string } | null;
  link: TeamInviteLink | null; who: { name: string; email: string; role: string } | null; linkOnly: boolean };
/** `linkOnly` (Brand 3.0, MGT-133-AC9): no sender exists, so the form says it makes a link the administrator passes on.
 * Without it the form is unchanged. `rowLinks` (3.0): an Email that already has an open invitation leads to that person's
 * row and its 「重新產生連結」 (MGT-133-AC2a). */
export function TeamInviteForm({ linkOnly = false, rowLinks = false, draw }: { linkOnly?: boolean; rowLinks?: boolean; /** Brand 4.0 (v4/team-invite.tsx) draws the same request itself. */ draw?: (view: TeamInviteDrawing) => ReactNode }) {
  const t = useT();
  const locale = useLocale();
  const team = brandV3TeamCopy(locale);
  const words = linkOnly ? team : null;
  const pathname = usePathname();
  const [link, setLink] = useState<TeamInviteLink | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<{ id: string; email: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [onEmail, setOnEmail] = useState(false);
  const [who, setWho] = useState<TeamInviteDrawing["who"]>(null);
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    setLink(null);
    setError("");
    setOpen(null);
    setBusy(false);
    function clear() {
      generation.current += 1;
      setLink(null);
    }
    window.addEventListener("pagehide", clear);
    return () => {
      generation.current += 1;
      window.removeEventListener("pagehide", clear);
    };
  }, [pathname]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const current = ++generation.current;
    setBusy(true);
    setLink(null);
    setError("");
    setOpen(null);
    try {
      const result = await actionCreateTeamInviteLink(fields);
      if (current !== generation.current) return;
      if (!result.ok) {
        setError(errorText(t, result.error));
        setOnEmail(result.error === "errors.email" || result.error === "errors.emailTaken");
        if ("openInvitationId" in result && result.openInvitationId) setOpen({ id: result.openInvitationId, email: String(fields.get("email") ?? "").trim() });
        return;
      }
      setLink({ url: result.url, expiresAt: result.expiresAt, email: result.email });
      setWho({ name: String(fields.get("name") ?? "").trim(), email: result.email, role: String(fields.get("role") ?? "") });
      form.reset();
    } catch {
      if (current === generation.current) setError(t("i_generic"));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  if (draw) return draw({ submit: (event) => void submit(event), busy, error, onEmail, open, link, who, linkOnly });

  return (
    <div className="card pad">
      <form onSubmit={submit}>
        <h3>{t("s_f320582")}</h3>
        {error ? <div className="alert bad" role="alert">{open ? `${open.email} · ` : null}{open && rowLinks ? team.statusInvited : error}
          {open && rowLinks ? <> · <a href={teamInviteRowHref(open.id)} data-testid="team-invite-open">{team.resend}</a></> : null}</div> : null}
        <div className="fg">
          <label className="f">{words?.linkEmail ?? t("i_invite_email")}</label>
          <input className="inp" name="email" type="email" required data-testid="invite-email" placeholder={t("i_ph_email")} />
        </div>
        <div className="fg">
          <label className="f">{t("i_name")}</label>
          <input className="inp" name="name" data-testid="invite-name" />
        </div>
        <div className="fg">
          <label className="f">{t("i_role_label")}</label>
          <select className="inp" name="role" defaultValue="manager" data-testid="invite-role">
            <option value="manager">{t("i_role_manager")}</option>
            <option value="accountant">{t("i_role_accountant")}</option>
            <option value="maintenance">{t("i_role_maintenance")}</option>
            <option value="admin">{t("i_role_admin")}</option>
          </select>
          <div className="hint">{t("i_role_hint")}</div>
        </div>
        {words ? <p>{words.linkNote}</p> : null}
        <button className="btn pri" type="submit" disabled={busy} aria-busy={busy || undefined}>{words?.linkCreate ?? t("s_1af94ab")}</button>
        <p className="small muted">{t("i_team_invite_rotates")}</p>
      </form>
      {link && words ? <p role="status" data-testid="team-invite-ready">{words.linkReady}</p> : null}
      {link ? <TeamInviteLinkDisplay link={link} /> : null}
    </div>
  );
}
