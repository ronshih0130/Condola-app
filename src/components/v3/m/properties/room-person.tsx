import React from "react";
import Link from "@/components/link";
import type { Locale } from "../../../../i18n";
import { mgt172RoomPerson } from "./room-row-rules";
import type { Mgt172Room } from "./room-rows";

/** The one person of a room's row (MGT-202-AC5c), never the tenant who has left. Whoever comes next and has no lease yet leads to their own page, if
 * they have one. Beside a lease 「租客」 does. */
export function RoomPerson({ row, locale }: { row: Mgt172Room; locale: Locale }) {
  const name = mgt172RoomPerson(row, locale);
  return row.invite && !row.leaseId && row.tenantHref ? <Link href={row.tenantHref} data-testid="room-next-person">{name}</Link> : <>{name}</>;
}
