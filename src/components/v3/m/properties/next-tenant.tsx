import React from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../../i18n";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { letRoomsCopy } from "../../../../i18n/lanes/lease-let-rooms";
import type { NextTenant } from "../../../../server/next-tenant";
import { displaySampleName } from "../../../../server/sandbox-data";
import { RoomInviteListAction } from "../lists/room-invite-action";
import { RoomInviteButtonV4 } from "../../../v4/room-invite-button";

/** The next tenant of a room whose present tenant has a recorded move-out day: 「邀請租客」, then who was invited or joined and 「建立租約」. */
export function NextTenantCard({ next, targetId, place, locale, v4 = false }: { next: NextTenant; targetId: string; place: string; locale: Locale; v4?: boolean }) {
  const c = mgt172Copy(locale), t = makeT(locale);
  const invite = { targetId, place, locale, callingCode: next.callingCode };
  return <section className={v4 ? "b4-room-now" : "v3-property-card v3-property-overview-card mgt178-next"} data-testid="next-tenant">
    <p className={v4 ? "b4-m" : "muted"}>{letRoomsCopy(locale).nextLeaves}</p>
    {next.people.map(person => <div key={person.contactId} className={v4 ? "b4-room-go" : undefined} data-testid="next-tenant-person">
      <span>{displaySampleName(person.name)}{locale === "en" ? " · " : "・"}{person.state === "joined" ? c.joined : c.invited}</span>
      <Link className={v4 ? "b4-btn" : "btn o"} data-testid="next-tenant-lease" href={`/m/leases/new?roomId=${encodeURIComponent(targetId)}&tenantId=${encodeURIComponent(person.contactId)}`}>{t("s_f426ede")}</Link>
      {person.tenantPage && <Link className={v4 ? "b4-lk" : undefined} href={`/m/tenants/${person.contactId}`}>{t("s_74f19b0")}</Link>}
    </div>)}
    {!next.people.length && (v4 ? <div className="b4-room-go"><RoomInviteButtonV4 {...invite} /></div> : <RoomInviteListAction {...invite} />)}
  </section>;
}
