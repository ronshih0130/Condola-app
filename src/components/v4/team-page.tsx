import React from "react";
import { ErrorBanner } from "@/components/ui";
import { makeT } from "@/i18n";
import { brandV3TeamCopy } from "@/i18n/lanes/brand-v3-r5-team";
import { maintUnitAssignEnabledForOrg } from "@/server/b059-maint-unit-assign";
import { teamRead, teamRowActions, type TeamInvites, type TeamRowV3 } from "@/server/b073-team";
import { FREE_UNITS } from "@/server/billing";
import { demoModeEnabled } from "@/server/demo";
import { realEmailLaneEnabled } from "@/server/real-email-lane";
import type { Session } from "@/server/types";
import { upgradeGate } from "@/server/upgrade-gate";
import { assignEditHref } from "../v3/m/settings/assign";
import type { TeamQuery } from "../v3/m/settings/team-page";
import { TeamSecuritySwitch } from "../v3/m/settings/team-security-switch";
import { TeamErrorV4, TeamFullV4, TeamPermissionsV4, TeamPersonV4, TeamV4 } from "./team";
import { TeamInviteFormV4, TeamInvitePlainV4, TeamRelinkFormV4 } from "./team-invite";

/** The 4.0 look of TeamV3Section: the same read, seat count, invite gate and plan gate, decided on the server. `who` is one person's panel, with `link` or
 * `off` for the question before a new link or before 停用. */
export async function TeamV4Section({ session, invites, query }: { session: Session; invites: TeamInvites; query: TeamQuery & { who?: string; link?: string; off?: string } }) {
  const read = await teamRead(session), { locale } = session;
  if (read.state === "forbidden") return null;
  if (read.state !== "ready") return <TeamErrorV4 locale={locale} />;
  if (query.perms === "1") return <TeamPermissionsV4 locale={locale} />;
  const t = makeT(locale), emailLive = realEmailLaneEnabled(session.orgId, process.env), panel = query.add === "1" ? (read.full ? "full" : "add") : "none";
  let plans = true;
  if (panel === "full") {
    try { plans = !(await upgradeGate(session, FREE_UNITS)).redirectTo; } catch { return <TeamErrorV4 locale={locale} />; }
  }
  const assign = await maintUnitAssignEnabledForOrg(session.orgId);
  const actionsOf = (row: TeamRowV3) => teamRowActions(row, { invites, full: read.full });
  const assignOf = (row: TeamRowV3) => { const id = row.memberId ?? row.invitationId; return assign && row.role === "maintenance" && row.status !== "disabled" && id ? assignEditHref(id) : null; };
  const person = query.who ? read.rows.find(row => row.key === query.who) : undefined, primary = person ? actionsOf(person).primary : null;
  return <TeamV4 locale={locale} rows={read.rows} seats={read.seats} actionsOf={actionsOf} assignOf={assignOf}
    security={read.security ? <TeamSecuritySwitch locale={locale} required={read.security.required} look="v4" /> : null}
    notice={<><ErrorBanner t={t} error={query.error} />
      {query.token && demoModeEnabled() ? <div className="alert info" data-testid="invite-link">{emailLive ? null : <p>{brandV3TeamCopy(locale).linkReady}</p>}{t("i_invite_link", { path: `/join#t=${query.token}` })}</div> : null}</>}
    panel={panel === "full" ? <TeamFullV4 locale={locale} seats={read.seats} plans={plans} />
      : panel === "add" ? invites === "live" ? <TeamInviteFormV4 linkOnly={!emailLive} /> : <TeamInvitePlainV4 closed={invites === "closed"} linkOnly={!emailLive} />
      : !person ? null : query.link === "1" && primary && person.invitationId
        ? <TeamRelinkFormV4 key={person.key} invitationId={person.invitationId} legacy={primary === "resend-legacy"} who={{ name: person.name, email: person.contact ?? "", role: person.role }} />
        : <TeamPersonV4 key={`${person.key}:${query.off ?? ""}`} locale={locale} row={person} colleagues={read.rows} actions={actionsOf(person)} assignHref={assignOf(person)} off={query.off === "1"} />} />;
}
