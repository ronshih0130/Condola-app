import React from "react";
import { makeT, type Locale } from "../../i18n";
import { unitInviteGuidance } from "../../i18n/lanes/unit-invite-guidance";
import { leaseWizardPath } from "../../lib/staff-invite";

export function LeaseInviteGuidance({ locale, leaseId, roomId, roomInviteOn = false }: {
  locale: Locale; leaseId: string | null; roomId?: string; roomInviteOn?: boolean;
}) {
  const c = unitInviteGuidance[locale], t = makeT(locale);
  return <>
    {(leaseId || !roomInviteOn) && <p>{leaseId ? c.pointer : roomId ? c.noRoomLease : c.noLease}</p>}
    <a className="si-button si-primary" rel="noreferrer" href={leaseId ? `/m/leases/${encodeURIComponent(leaseId)}` : leaseWizardPath(roomId)}>
      {t(leaseId ? "es_DASH_C_leases" : "s_f426ede")}
    </a>
  </>;
}
