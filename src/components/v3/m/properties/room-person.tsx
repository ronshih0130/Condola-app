import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../../i18n";
import { formerLease, mgt172RoomPerson } from "./room-row-rules";
import type { Mgt172Room } from "./room-rows";

/** The person of a room's row. Once the tenant has left: who comes next and who has left, each with the way to their own page (MGT-231). */
export function RoomPerson({ row, locale }: { row: Mgt172Room; locale: Locale }) {
  const former = formerLease(row, locale);
  if (!former) return <>{mgt172RoomPerson(row, locale)}</>;
  return <>
    {row.invite ? row.tenantHref ? <Link href={row.tenantHref} data-testid="room-next-person">{row.invite.name}</Link> : <span>{row.invite.name}</span> : null}
    <Link href={former.href} data-testid="room-former">{former.label}</Link>
  </>;
}
