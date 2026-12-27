import { companyTodaySql } from "./paid-date";

/** Both owner lists bind the session organization at $1. Use that constant for
 * the day so the zone lookups are independent of the outer property rows.
 * RLS can also admit staff/tenant rows for multi-role users, so intersect it with
 * the selected owner persona's current property_owners authority explicitly.
 */
export function ownerPropertyScope(property: string) {
 return `EXISTS (SELECT 1 FROM property_owners b036_po
  JOIN contacts b036_c ON b036_c.id=b036_po.owner_contact_id AND b036_c.org_id=b036_po.org_id
  WHERE b036_po.org_id=$1 AND b036_po.property_id=${property} AND b036_c.user_id=auth.uid()
   AND b036_c.is_owner AND b036_c.archived_at IS NULL
   AND b036_po.effective_from<=${companyTodaySql("$1")}
   AND (b036_po.effective_to IS NULL OR b036_po.effective_to>${companyTodaySql("$1")}))`;
}
