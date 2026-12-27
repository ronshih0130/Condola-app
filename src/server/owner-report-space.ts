import type { Client } from "pg";
import { displaySampleName } from "../sample-name";
import { ownerUnits } from "./b092-owner-units";
import { logServerError } from "./errors";
import { spaceKey } from "./own39-next-lease";
import type { Session } from "./types";

/**
 * OWN-38-AC11: which unit or room a tenant's payment is for, for the owner who may already open that payment. The caller passes only
 * payments that the owner's own read returned, inside `ownerElevated`. `space` is written as in 我的物件 (app.b092_owner_units).
 */
export type PaymentSpace = {
  space: string | null; unitId: string | null; roomId: string | null;
  /** The primary tenant, if this is the lease that 我的物件 shows for the unit or room and it hasn't ended. For `shownTenant` alone. */
  primary: string | null;
};
export async function paymentSpacesOn(elevated: Client, orgId: string, paymentIds: string[]): Promise<Map<string, PaymentSpace>> {
  if (!paymentIds.length) return new Map();
  const rows = (await elevated.query<PaymentSpace & { payment: string }>(`SELECT p.id::text AS payment, l.unit_id::text AS "unitId", l.target_room_id::text AS "roomId",
      CASE WHEN r.id IS NULL THEN u.label ELSE u.label || ' ' || r.label END AS space,
      CASE WHEN NOT app.b124_lease_ended(l.status::text, l.terminated_on, l.moved_out_on, day.today) AND l.id = (SELECT o.id FROM public.leases o
          WHERE o.org_id=l.org_id AND o.unit_id=l.unit_id AND o.target_room_id IS NOT DISTINCT FROM l.target_room_id
            AND o.status IN ('active','pending_signature') AND o.start_date <= day.today ORDER BY o.start_date DESC, o.id LIMIT 1)
        THEN (SELECT c.display_name FROM public.lease_parties lp JOIN public.contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id
          WHERE lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary' ORDER BY c.id LIMIT 1) END AS "primary"
    FROM public.payments p
    JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
    JOIN public.properties pr ON pr.org_id=p.org_id AND pr.id=l.property_id
    CROSS JOIN LATERAL (SELECT (clock_timestamp() AT TIME ZONE pr.timezone)::date AS today) day
    LEFT JOIN public.units u ON u.org_id=p.org_id AND u.id=l.unit_id
    LEFT JOIN public.rooms r ON r.org_id=p.org_id AND r.id=l.target_room_id
    WHERE p.org_id=$1 AND p.id=ANY($2::uuid[])`, [orgId, paymentIds])).rows;
  return new Map(rows.map(({ payment, ...row }) => [payment, { ...row, space: row.space?.trim() || null }]));
}

/**
 * The tenant's name for the open drawer (CoS 2026-12-26): only what the same owner reads in 我的物件 at this moment, from that read itself. So no
 * name where the company hides names or for a property they no longer own. It must also be this payment's own tenant: 我的物件 is read a moment
 * later, and by then the next lease may have begun.
 */
export async function shownTenant(session: Session, at: PaymentSpace | undefined, read: typeof ownerUnits = ownerUnits): Promise<string | undefined> {
  if (!at?.unitId || !at.primary) return undefined;
  // Without this read the payment can still be confirmed; the name is then missing, not guessed.
  const units = await read(session).catch(error => { logServerError("owner_report_tenant", error); return null; });
  if (units?.state !== "ready") return undefined;
  const key = spaceKey(at.unitId, at.roomId), name = units.rows.find(row => spaceKey(row.unitId, row.roomId) === key)?.tenant;
  return name && name === at.primary ? displaySampleName(name) || undefined : undefined;
}
