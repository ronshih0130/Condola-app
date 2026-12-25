import React from "react";
import type { Locale } from "../../../i18n";
import { makeT } from "../../../i18n";
import { inviteAcceptCopy } from "../../../i18n/lanes/brand-v3-invite-accept";
import { InviteShellV3 } from "./invite-shell";

const fill = (template: string, company: string) => template.replaceAll("{company}", company);

/** PLT-76-AC13: signed in as a colleague. `out`: another Email joins, after signing out; without it only the company can help. */
export type StaffHere = { text: string; out: { button: string; first: string } | null };

/** PLT-56-AC7 / PLT-76-AC11: signed in as another account. Says that and nothing about either account; signing out returns to the same invitation. */
export function InviteOtherAccountV3({ locale, company, signOutAction, staff }: { locale: Locale; company: string; signOutAction: string; staff?: StaffHere }) {
  const copy = inviteAcceptCopy(locale);
  const t = makeT(locale);
  return <InviteShellV3 brand={copy.brand} context={fill(copy.context, company)} title={fill(copy.title, company)}>
    <div className="inv-v3-stack">
      <h2 className="inv-v3-lead" data-testid="portal-invite-title">{t("i_portal_invite_title", { firm: company })}</h2>
      <p data-testid="portal-other-account">{staff?.text ?? fill(copy.otherAccount, company)}</p>
      {staff?.out ? <p>{staff.out.first}</p> : null}
      {staff && !staff.out ? null : <form action={signOutAction} method="post">
        <button className="inv-v3-btn pri" type="submit" data-testid="portal-sign-out-continue">{staff?.out?.button ?? t("i_portal_sign_out_continue")}</button>
      </form>}
    </div>
  </InviteShellV3>;
}
