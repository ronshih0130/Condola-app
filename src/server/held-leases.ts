import type { Client } from "pg";
import { isUuid } from "./repair-rules";

export const BILL_LEASE_LIMIT = 2000;
export type BillWarnings = { heldCount?: number; held?: HeldLease[] };
export type HeldLease = { leaseId: string; place: string; tenant: string | null; start: string; pending: boolean };

// MGT-185a AC7. Independent of the candidate month, planner caps and unsupported rows.
// Only called after staff billing admission, with the selected org pinned.
export async function heldLeases(client: Client, orgId: string): Promise<BillWarnings> {
  const { rows } = await client.query<HeldLease & { total: number }>(`SELECT (count(*) OVER ())::int AS total, l.id::text AS "leaseId", l.start_date::text AS start,
      l.deposit_hold='pending' AS pending, pr.name || ' ' || u.label || coalesce(' ' || r.label,'') AS place,
      (SELECT c.display_name FROM lease_parties p JOIN contacts c ON c.org_id=p.org_id AND c.id=p.contact_id
       WHERE p.org_id=l.org_id AND p.lease_id=l.id AND p.role='primary' ORDER BY p.id LIMIT 1) AS tenant
    FROM leases l JOIN organizations o ON o.id=l.org_id
    JOIN properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id
    JOIN units u ON u.org_id=l.org_id AND u.id=l.unit_id
    LEFT JOIN rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
    WHERE l.org_id=$1 AND l.deposit_hold IN ('pending','covered')
      AND pr.archived_at IS NULL AND u.archived_at IS NULL AND r.archived_at IS NULL
      AND NOT app.b124_lease_ended(l.status::text,l.terminated_on,l.moved_out_on,(now() AT TIME ZONE o.timezone)::date)
    ORDER BY place, l.id LIMIT $2`, [orgId, BILL_LEASE_LIMIT]).catch(() => { throw new Error("Held leases unavailable"); });
  for (const r of rows) {
    if (!isUuid(r.leaseId) || !r.place || !/^\d{4}-\d\d-\d\d$/.test(r.start) || typeof r.pending !== "boolean"
      || (r.tenant !== null && typeof r.tenant !== "string")) throw new TypeError("Invalid held lease");
  }
  if (!rows.length) return {};
  const heldCount = rows[0].total;
  if (!Number.isSafeInteger(heldCount) || heldCount < rows.length) throw new TypeError("Invalid held count");
  return { heldCount, held: rows.map(({ leaseId, place, tenant, start, pending }) => ({ leaseId, place, tenant, start, pending })) };
}
