import React from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../../i18n";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { letRoomsCopy } from "../../../../i18n/lanes/lease-let-rooms";
import type { NextTenant } from "../../../../server/next-tenant";
import { displaySampleName } from "../../../../server/sandbox-data";
import { RoomInviteListAction } from "../lists/room-invite-action";
import { RoomInviteButtonV4 } from "../../../v4/room-invite-button";
import { listDate } from "../wide-list-format";
import { owedHref } from "./overview-rules";
import type { Mgt178Neighbour } from "./room-page-rules";
import { owedWords } from "./room-row-rules";

/** MGT-202-AC5c, below the room's lease: 「下一份租約」 while the present tenant is there, and 「前一位租客」 after a move-out, each with the way to
 * that lease, because the deposit still has to be settled there. Only the last former tenant is named. What is still owed, for those who may see
 * bills, stands beside them, or alone when it is a tenant before them who owes: the same words and link as in the room's row. */
export function RoomLeaseLines({ next, former, earlier, currency, money, locale, v4 = false }: { next?: Mgt178Neighbour; former?: Mgt178Neighbour; earlier?: { leaseId: string; owed: string; reported?: true }; currency: string; money: boolean; locale: Locale; v4?: boolean }) {
  if (!money) earlier = undefined;
  if (!next && !former && !earlier) return null;
  const words = letRoomsCopy(locale), link = v4 ? "b4-lk" : undefined;
  const say = (text: string, lease: Mgt178Neighbour) => {
    const [before, after] = text.replace("{date}", listDate(lease.day, lease.day, true)).split("{tenant}"), name = displaySampleName(lease.tenant ?? "");
    return name ? `${before}${name}${after}` : `${before}${after.replace(/^(・| · )/, "")}`;
  };
  return <section className={v4 ? "b4-room-now" : "v3-property-card v3-property-overview-card mgt178-next"} data-testid="room-leases">
    {next ? <div className={v4 ? "b4-room-go" : undefined} data-testid="room-next-lease"><span>{say(words.nextLease, next)}</span>
      <Link className={link} href={`/m/leases/${encodeURIComponent(next.leaseId)}`}>{words.viewNext}</Link></div> : null}
    {former ? <div className={v4 ? "b4-room-go" : undefined} data-testid="room-former-lease"><span>{say(words.formerLease, former)}</span>
      <Link className={link} href={`/m/leases/${encodeURIComponent(former.leaseId)}`}>{words.viewLease}</Link>
      {money && former.owed ? <Link className={link} href={owedHref(former.leaseId)} data-testid="room-owed">{owedWords({ amount: former.owed, currency, reported: former.reported }, locale)}</Link> : null}</div> : null}
    {earlier ? <div className={v4 ? "b4-room-go" : undefined}><Link className={link} href={owedHref(earlier.leaseId)} data-testid="room-owed">{owedWords({ amount: earlier.owed, currency, reported: earlier.reported }, locale)}</Link></div> : null}
  </section>;
}

/** MGT-202-AC5e, the next tenant of a room whose present tenant has a recorded move-out day: who was invited or joined, each with 「建立租約」,
 * and always 「邀請租客」 beside 「建立租約」 for somebody else, because whoever joined the room need not be the next tenant.
 * `filled`, 4.0 only: the page has no filled button yet, so the lease of whoever has joined gets it. */
export function NextTenantCard({ next, targetId, place, locale, v4 = false, filled = false }: { next: NextTenant; targetId: string; place: string; locale: Locale; v4?: boolean; filled?: boolean }) {
  const c = mgt172Copy(locale), t = makeT(locale), words = letRoomsCopy(locale);
  const lease = `/m/leases/new?roomId=${encodeURIComponent(targetId)}`, waits = filled ? next.people.find(person => person.state === "joined") : undefined;
  const invite = { targetId, place, locale, callingCode: next.callingCode };
  return <section className={v4 ? "b4-room-now b4-room-next" : "v3-property-card v3-property-overview-card mgt178-next"} data-testid="next-tenant">
    <p className={v4 ? "b4-m" : "muted"}>{words.nextLeaves}</p>
    {next.people.map(person => <div key={person.contactId} className={v4 ? "b4-room-go" : undefined} data-testid="next-tenant-person">
      <span>{displaySampleName(person.name)}{locale === "en" ? " · " : "・"}{person.state === "joined" ? c.joined : c.invited}</span>
      <Link className={v4 ? `b4-btn${person === waits ? " pri" : ""}` : "btn o"} data-testid="next-tenant-lease"
        aria-label={words.forPerson.replace("{tenant}", () => displaySampleName(person.name))} href={`${lease}&tenantId=${encodeURIComponent(person.contactId)}`}>{t("s_f426ede")}</Link>
      {person.tenantPage && <Link className={v4 ? "b4-lk" : undefined} href={`/m/tenants/${person.contactId}`}>{t("s_74f19b0")}</Link>}
    </div>)}
    <div className={v4 ? "b4-room-go" : undefined}>{v4 ? <RoomInviteButtonV4 {...invite} /> : <RoomInviteListAction {...invite} />}
      <Link className={v4 ? "b4-lk" : undefined} data-testid="next-tenant-new-lease" href={lease}>{next.people.length ? words.forOther : t("s_f426ede")}</Link></div>
  </section>;
}
