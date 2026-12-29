import React, { type ReactNode } from "react";
import { makeT, type Locale } from "../../i18n";
import { inviteAcceptCopy } from "../../i18n/lanes/brand-v3-invite-accept";
import { brandV4InviteCopy } from "../../i18n/lanes/brand-v4-invite";
import { lineTenantCopy } from "../../i18n/line-tenant";
import { inviteTokens } from "../v3/invite/invite-shell";
import { linkShellV4 } from "../v3/link-shell-v4";
import { BrandImage } from "../brand";
import { GateV4 } from "./gate";
import type { StaffHere } from "../v3/invite/invite-states";

// Link pages carry their own 4.0 styles. PLT-81 provides the wordmark from the existing client locale.
export function InviteFrameV4({ locale, children }: { locale?: Locale; children: ReactNode }) {
  const shell = linkShellV4(true, inviteTokens);
  return <div className="b4-invite" data-testid="invite-accept-v4" {...shell.attributes}>
    {/* eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, like the 3.0 invitation shell */}
    <link rel="stylesheet" href="/brand/v4/components.css" />
    {shell.sheets}
    <main><GateV4>{locale ? <p className="wm"><BrandImage v2 variant="horizontal" locale={locale} alt={inviteAcceptCopy(locale).brand} /></p> : null}{children}</GateV4></main>
  </div>;
}

/** PLT-56-AC7 / PLT-76-AC11, 4.0 look: signed in as another account. Names neither account. */
export function InviteOtherAccountV4({ locale, company, signOutAction, staff }: { locale: Locale; company: string; signOutAction: string; staff?: StaffHere }) {
  const copy = inviteAcceptCopy(locale), fill = (text: string) => text.replaceAll("{company}", company);
  return <InviteFrameV4 locale={locale}>
    <h1 className="b4-h1" data-testid="portal-invite-title">{fill(copy.lead)}</h1>
    <p data-testid="portal-other-account">{staff?.text ?? fill(copy.otherAccount)}</p>
    {staff?.out ? <p className="b4-help">{staff.out.first}</p> : null}
    {staff && !staff.out ? null : <form action={signOutAction} method="post">
      <button className="b4-btn pri wide" type="submit" data-testid="portal-sign-out-continue">{staff?.out?.button ?? makeT(locale)("i_portal_sign_out_continue")}</button>
    </form>}
  </InviteFrameV4>;
}

/** A link nobody can join with. It names no company, because the page is told none (#319, #490).
 * `wait` is the message of a state that passes by itself; without it the link is dead. */
export function InviteClosedV4({ locale, wait }: { locale: Locale; wait: string | null }) {
  const c = brandV4InviteCopy(locale);
  return <InviteFrameV4 locale={locale}>
    <h1 className="b4-h1">{wait ? makeT(locale)("i_accept_title") : inviteAcceptCopy(locale).deadTitle}</h1>
    <p data-testid="invite-state">{wait ?? c.dead}</p>
    {wait ? null : <div className="b4-row b4-gate-lks"><a className="b4-lk" href="/login">{c.haveAccount}</a></div>}
  </InviteFrameV4>;
}

/** PLT-75: back from LINE in a window that no longer knows the invitation. */
export function InviteLostV4({ locale }: { locale: Locale }) {
  const copy = lineTenantCopy(locale);
  return <InviteFrameV4 locale={locale}>
    <h1 className="b4-h1">{copy.unfinished}</h1>
    <p>{copy.differentWindow}</p>
    <p>{copy.reopen}</p>
  </InviteFrameV4>;
}
