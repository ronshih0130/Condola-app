import React from "react";
import type { Locale } from "../../../i18n";
import { makeT } from "../../../i18n";
import { inviteAcceptCopy } from "../../../i18n/lanes/brand-v3-invite-accept";
import { InviteShellV3 } from "./invite-shell";

const fill = (template: string, company: string) => template.replaceAll("{company}", company);

/** R10-JOIN-DEAD on the 3.0 invite page (PLT-56-AC1: dead links follow R10-JOIN-DEAD): one sentence, no button,
 * no data beyond the company name. Shown for expired, revoked and used owner/tenant links only. */
export function InviteDeadV3({ locale, company }: { locale: Locale; company: string }) {
  const copy = inviteAcceptCopy(locale);
  return <InviteShellV3 brand={copy.brand} context={fill(copy.context, company)} title={copy.deadTitle}>
    <h2 className="inv-v3-lead" data-testid="invite-state">{fill(copy.dead, company)}</h2>
  </InviteShellV3>;
}

/** PLT-56-AC7 (Round 17 Q3): signed in as another account — today's content for that state inside the 3.0 card
 * (same strings, test ids and sign-out form as the v2 page). */
export function InviteOtherAccountV3({ locale, company, inviteEmail, currentEmail, signOutAction }: {
  locale: Locale; company: string; inviteEmail: string; currentEmail: string; signOutAction: string;
}) {
  const copy = inviteAcceptCopy(locale);
  const t = makeT(locale);
  return <InviteShellV3 brand={copy.brand} context={fill(copy.context, company)} title={fill(copy.title, company)}>
    <div className="inv-v3-stack">
      <h2 className="inv-v3-lead" data-testid="portal-invite-title">{t("i_portal_invite_title", { firm: company })}</h2>
      <label className="inv-v3-field">
        <span>{t("i_portal_login_email")}</span>
        <input className="inv-v3-inp" type="email" value={inviteEmail} readOnly data-testid="portal-email" autoComplete="off" />
      </label>
      <div className="inv-v3-note" data-testid="portal-other-account">
        {t("i_portal_signed_in_other", { current: currentEmail, invite: inviteEmail })}
      </div>
      <form action={signOutAction} method="post">
        <button className="inv-v3-btn pri" type="submit" data-testid="portal-sign-out-continue">{t("i_portal_sign_out_continue")}</button>
      </form>
    </div>
  </InviteShellV3>;
}
