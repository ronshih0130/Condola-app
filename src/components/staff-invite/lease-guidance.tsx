import React from "react";
import { makeT, type Locale } from "../../i18n";
import { unitInviteGuidance } from "../../i18n/lanes/unit-invite-guidance";
import { leaseWizardPath } from "../../lib/staff-invite";

export function LeaseInviteGuidance({ locale, leaseId, room = false }: {
  locale: Locale; leaseId: string | null; room?: boolean;
}) {
  const c = unitInviteGuidance[locale], t = makeT(locale);
  return <>
    <p>{leaseId ? c.pointer : room ? c.noRoomLease : c.noLease}</p>
    <a className="si-button si-primary" rel="noreferrer" href={leaseId ? `/m/leases/${encodeURIComponent(leaseId)}` : leaseWizardPath()}>
      {t(leaseId ? "es_DASH_C_leases" : "s_f426ede")}
    </a>
  </>;
}
