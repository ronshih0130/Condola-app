import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { brandV3AssignCopy } from "@/i18n/lanes/brand-v3-assign";
import { brandV3TeamCopy, fill } from "@/i18n/lanes/brand-v3-r5-team";
import { brandV4TeamCopy } from "@/i18n/lanes/brand-v4-team";
import { actionMemberActive, actionMemberRole, actionRevokeInvite } from "@/server/auth-actions";
import { handoverTargets, offboardingBlock } from "@/server/b073-offboarding";
import { teamPermissionMatrix, type TeamRowActions, type TeamRowV3, type TeamSeats } from "@/server/b073-team";
import { ROLE_KEYS } from "@/server/perms";
import { ResponsiveList } from "../v3/m/responsive-list";
import { PLANS_HREF, roleLabel, seatLead, TEAM_HREF } from "../v3/m/settings/team";
import { SheetV4 } from "./sheet";
import { RoleSelectV4 } from "./team-role";

const Chevron = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>;
const Frame = ({ children, ...rest }: { children: ReactNode } & Omit<React.HTMLAttributes<HTMLElement>, "children">) => <div className="b4"><div className="b4-region"><section className="b4-team" {...rest}>{children}</section></div></div>;
const More = ({ locale }: { locale: Locale }) => <Link className="b4-back b4-phone" href="/m/more"><Chevron />{brandV3NavigationCopy(locale).more}</Link>;
/** One person's panel: 「更多」, or with `step` the question before a new link or before 停用. */
export const personHref = (key: string, step?: "link" | "off") => `/m/team?who=${encodeURIComponent(key)}${step ? `&${step}=1` : ""}`;

export const TeamLoadingV4 = ({ locale }: { locale: Locale }) => <Frame aria-busy="true" aria-label={brandV3TeamCopy(locale).title} data-testid="team-loading"><More locale={locale} /><div className="b4-sk" aria-hidden="true"><i /><i /><i /><i /></div></Frame>;
export function TeamErrorV4({ locale }: { locale: Locale }) {
  const c = brandV3TeamCopy(locale);
  return <Frame data-testid="team-error"><More locale={locale} /><h1 className="b4-h1">{c.title}</h1><div className="b4-empty" role="alert"><p className="b4-say">{c.readFailed}</p><a className="b4-btn" href={TEAM_HREF}>{c.retry}</a></div></Frame>;
}

/** MGT-133-AC3: read only, from perms.ts. The four descriptions stand where a role is chosen (AC2). */
export function TeamPermissionsV4({ locale }: { locale: Locale }) {
  const t = makeT(locale);
  return <Frame data-testid="team-perms"><Link className="b4-back" href={TEAM_HREF}><Chevron />{brandV3TeamCopy(locale).title}</Link><h1 className="b4-h1">{brandV4TeamCopy(locale).table}</h1>
    <table className="b4-tb b4-team-perms" data-testid="team-matrix"><thead><tr><th scope="col">{t("i_permission")}</th>{ROLE_KEYS.map(role => <th scope="col" key={role}>{roleLabel(locale, role)}</th>)}</tr></thead>
      <tbody>{teamPermissionMatrix().map(row => <tr key={row.key} data-perm={row.key}><th scope="row">{t(row.label)}</th>{ROLE_KEYS.map(role => <td key={role}>{row.roles[role] ? "✓" : "—"}</td>)}</tr>)}</tbody></table></Frame>;
}

const statusOf = (locale: Locale, row: TeamRowV3) => { const c = brandV3TeamCopy(locale); return { active: c.statusActive, invited: c.statusInvited, paused: c.statusPaused, disabled: makeT(locale)("i_status_disabled") }[row.status]; };
const Status = ({ locale, row }: { locale: Locale; row: TeamRowV3 }) => <><span className={`b4-st ${row.status === "invited" ? "warn" : "mute"}`}>{statusOf(locale, row)}</span>
  {row.status === "paused" ? <span className="b4-m b4-line">{brandV3TeamCopy(locale).pausedSub}</span> : null}</>;

/** Brand 4.0 團隊 (hub wave6 `s-team*`): the same people, seats, actions and gates as today (MGT-133). Whoever hasn't joined comes first, and the rest of a
 * person's actions are in one panel. */
export function TeamV4({ locale, rows, seats, actionsOf, assignOf, security, notice, panel }: {
  locale: Locale; rows: TeamRowV3[]; seats: TeamSeats; actionsOf: (row: TeamRowV3) => TeamRowActions; assignOf: (row: TeamRowV3) => string | null;
  security: ReactNode; notice: ReactNode; panel: ReactNode;
}) {
  const c = brandV3TeamCopy(locale), v = brandV4TeamCopy(locale), t = makeT(locale);
  const people = [...rows.filter(row => row.status === "invited"), ...rows.filter(row => row.status !== "invited")];
  const acts = (row: TeamRowV3) => {
    const actions = actionsOf(row), again = actions.more.includes("reactivate") && row.memberId;
    const more = !again && (actions.more.length > 0 || assignOf(row)) ? <Link className="b4-lk" href={personHref(row.key)} aria-label={`${c.more} ${row.name}`} scroll={false}>{c.more}</Link> : null;
    return { wide: actions.primary !== null, node: <>{actions.primary ? <Link className="b4-btn" href={personHref(row.key, "link")} scroll={false} data-testid="team-resend">{c.resend}</Link> : null}
      {again ? <form action={actionMemberActive}><input type="hidden" name="memberId" value={again} /><input type="hidden" name="active" value="1" /><button className="b4-btn" type="submit">{t("i_reactivate")}</button></form> : null}{more}</> };
  };
  return <Frame aria-labelledby="b4-team-title" data-testid="team">
    <More locale={locale} />{notice}
    <header className="b4-ttl"><div><h1 id="b4-team-title" className="b4-h1">{seatLead(locale, seats)}</h1><p className="b4-m">{c.leadNote}</p></div>
      <Link className="b4-btn" href={`${TEAM_HREF}?add=1`} scroll={false} data-testid="team-add">{c.add}</Link></header>
    <ResponsiveList className="b4-leases-list" enabled wide={<div className="v3-wide-only"><table className="b4-tb b4-team-tb" data-testid="team-list"><thead><tr><th scope="col">{c.colName}</th><th scope="col">{c.colRole}</th><th scope="col">{c.colStatus}</th><th scope="col"><span className="sr-only">{c.more}</span></th></tr></thead>
      <tbody>{people.map(row => <tr key={row.key} data-status={row.status}><td><b>{row.name}</b>{row.contact ? <span className="b4-m b4-line">{row.contact}</span> : null}</td><td>{roleLabel(locale, row.role)}</td><td><Status locale={locale} row={row} /></td><td><div className="b4-team-acts">{acts(row).node}</div></td></tr>)}</tbody></table></div>}>
      <div className="v3-narrow-only"><ul className="b4-list" data-testid="team-cards">{people.map(row => { const act = acts(row); return <li key={row.key} data-status={row.status} className={act.wide ? "b4-team-wait" : undefined}>
        <div><b>{row.name}</b>{row.contact ? <span className="b4-m b4-line">{row.contact}</span> : null}<span className="b4-line">{roleLabel(locale, row.role)}{v.separator}<Status locale={locale} row={row} /></span></div><div className="b4-team-acts">{act.node}</div></li>; })}</ul></div>
    </ResponsiveList>
    {security ? <section aria-labelledby="b4-team-rules" data-testid="team-security"><h2 id="b4-team-rules" className="b4-h2">{c.securityTitle}</h2>{security}</section> : null}
    <p><Link className="b4-lk" href={`${TEAM_HREF}?perms=1`} data-testid="team-perms-link">{c.perms}</Link></p>
    {panel}
  </Frame>;
}

/** MGT-133-AC5: the team is full, so nothing is invited. */
export function TeamFullV4({ locale, seats, plans }: { locale: Locale; seats: TeamSeats; plans: boolean }) {
  const c = brandV3TeamCopy(locale);
  return <SheetV4 title={c.fullTitle} close={c.close} back={TEAM_HREF}><p data-testid="team-full">{fill(c.fullBody, { used: seats.used, limit: seats.limit ?? "" })}</p>
    {plans ? <Link className="b4-btn wide" href={PLANS_HREF}>{c.plans}</Link> : null}</SheetV4>;
}

export function TeamPersonV4({ locale, row, colleagues, actions, assignHref, off }: { locale: Locale; row: TeamRowV3; colleagues: TeamRowV3[]; actions: TeamRowActions; assignHref: string | null; off: boolean }) {
  const c = brandV3TeamCopy(locale), v = brandV4TeamCopy(locale), t = makeT(locale), can = (action: TeamRowActions["more"][number]) => actions.more.includes(action);
  const block = row.offboarding ? offboardingBlock(row.offboarding) : null, repairs = row.offboarding?.openRepairs ?? 0, targets = repairs ? handoverTargets(colleagues, row.memberId) : [];
  if (off && can("deactivate") && row.memberId && !block) return <SheetV4 title={fill(v.offTitle, { name: row.name })} close={c.close} back={personHref(row.key)}>
    <form action={actionMemberActive} className="b4-form" data-testid="team-off"><input type="hidden" name="memberId" value={row.memberId} /><input type="hidden" name="active" value="0" /><input type="hidden" name="confirm" value="yes" />
      <p>{t("i_deactivate_note")}</p>
      {repairs ? <><dl className="b4-facts"><div><dt>{v.open}</dt><dd className="num">{repairs}</dd></div></dl>
        <label className="b4-f">{t("i_assignee")}<select className="b4-inp" name="handoverTarget" defaultValue="" required><option value="" disabled>{t("i_choose")}</option>{targets.map(target => <option key={target.id} value={target.id}>{target.name}</option>)}</select></label></> : null}
      <div className="b4-acts"><button type="submit" className="b4-btn wide del" disabled={repairs > 0 && !targets.length} data-testid="team-off-confirm">{t("i_deactivate_confirm")}</button><Link className="b4-lk" href={personHref(row.key)} scroll={false}>{c.cancel}</Link></div></form></SheetV4>;
  return <SheetV4 title={row.name} close={c.close} back={TEAM_HREF}><div className="b4-form" data-testid="team-person">
    {row.contact ? <p className="b4-m">{row.contact}</p> : null}
    {can("locked-self") ? <p className="b4-note">{t("i_own_role")}</p> : null}{can("locked-last-admin") ? <p className="b4-note">{t("i_last_admin")}</p> : null}
    {can("role") && row.memberId ? <form action={actionMemberRole} className="b4-form"><input type="hidden" name="memberId" value={row.memberId} /><RoleSelectV4 locale={locale} role={row.role} /><button type="submit" className="b4-btn pri wide">{t("i_save")}</button></form> : null}
    {assignHref ? <Link className="b4-lk" href={assignHref} data-testid="team-assign">{brandV3AssignCopy(locale).teamLink}</Link> : null}
    {can("deactivate") && row.memberId ? <section className="b4-team-off"><h3 className="b4-h2">{t("i_deactivate")}</h3>{block ? <p>{t(block === "errors.offboardingBillingAndRepairs" ? "i_offboarding_billing_and_repairs" : "i_forbidden")}</p>
      : <><p>{v.offShort}</p><Link className="b4-btn wide del" href={personHref(row.key, "off")} scroll={false} data-testid="team-off-open">{t("i_deactivate")}</Link></>}</section> : null}
    {can("revoke") && row.invitationId ? <form action={actionRevokeInvite}><input type="hidden" name="invitationId" value={row.invitationId} /><button type="submit" className="b4-btn wide del">{t("i_revoke")}</button></form> : null}
  </div></SheetV4>;
}

