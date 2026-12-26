import type { Client } from "pg";
import { ownerUnits, type OwnerUnitRow } from "./b092-owner-units";
import { logServerError } from "./errors";
import { spaceKey } from "./own39-next-lease";
import type { Session } from "./types";

/**
 * OWN-38-AC11: which unit or room a tenant's payment is for, for the owner who may already open that payment. The caller passes only
 * payments that the owner's own read returned, inside `ownerElevated`. `space` is written as in 我的物件 (app.b092_owner_units).
 */
export type PaymentSpace = {
  space: string | null; unitId: string | null; roomId: string | null;
  /** The payment's lease is the only one of its unit or room that has begun and runs. Then it is the lease that 我的物件 shows. */
  only: boolean;
};
export async function paymentSpacesOn(elevated: Client, orgId: string, paymentIds: string[]): Promise<Map<string, PaymentSpace>> {
  if (!paymentIds.length) return new Map();
  const rows = (await elevated.query<PaymentSpace & { payment: string }>(`SELECT p.id::text AS payment, l.unit_id::text AS "unitId", l.target_room_id::text AS "roomId",
      CASE WHEN r.id IS NULL THEN u.label ELSE u.label || ' ' || r.label END AS space,
      (SELECT count(*)=1 AND bool_and(o.id=l.id) FROM public.leases o WHERE o.org_id=l.org_id AND o.unit_id=l.unit_id
        AND o.target_room_id IS NOT DISTINCT FROM l.target_room_id AND o.status IN ('active','pending_signature')
        AND o.start_date <= (clock_timestamp() AT TIME ZONE pr.timezone)::date) IS TRUE AS only
    FROM public.payments p
    JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
    JOIN public.properties pr ON pr.org_id=p.org_id AND pr.id=l.property_id
    LEFT JOIN public.units u ON u.org_id=p.org_id AND u.id=l.unit_id
    LEFT JOIN public.rooms r ON r.org_id=p.org_id AND r.id=l.target_room_id
    WHERE p.org_id=$1 AND p.id=ANY($2::uuid[])`, [orgId, paymentIds])).rows;
  return new Map(rows.map(({ payment, ...row }) => [payment, { ...row, space: row.space?.trim() || null }]));
}

/**
 * The tenant's name for the drawer (CoS 2026-12-26): only what the same owner reads in 我的物件 at this moment, from that read itself. So no name
 * where the company hides names, for a property they no longer own or for a lease that has ended; nor when another lease could be the one shown there.
 */
export async function shownTenants(session: Session, spaces: ReadonlyMap<string, PaymentSpace>, read: typeof ownerUnits = ownerUnits): Promise<Map<string, string>> {
  const asked = [...spaces].filter(([, at]) => at.only && at.unitId);
  if (!asked.length) return new Map();
  // Without this read the payment can still be confirmed; the name is then missing, not guessed.
  const units = await read(session).catch(error => { logServerError("owner_report_tenant", error); return null; });
  if (units?.state !== "ready") return new Map();
  const shown = new Map<string, OwnerUnitRow>(units.rows.map(row => [spaceKey(row.unitId, row.roomId), row]));
  return new Map(asked.flatMap(([payment, at]) => { const name = shown.get(spaceKey(at.unitId!, at.roomId))?.tenant?.trim(); return name ? [[payment, name] as const] : []; }));
}
