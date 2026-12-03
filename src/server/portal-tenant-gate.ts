import type { Client } from "pg";

/** #324: only the exact current primary party, or a co-tenant in an explicitly enabled organization.
 * A missing/malformed flag is OFF. Query failures propagate so the caller's transaction rolls back.
 * For business writes, lock the selected party and org flag row through the transaction. */
export async function portalTenantPartyAllowedOn(
  c: Pick<Client, "query">, orgId: string, leaseId: string | null | undefined, contactId: string, lock = false,
): Promise<boolean> {
  if (!leaseId) return false;
  const result = await c.query(
    `SELECT 1 FROM lease_parties lp JOIN organizations o ON o.id=lp.org_id
       WHERE lp.org_id=$1 AND lp.lease_id=$2 AND lp.contact_id=$3
         AND (lp.role='primary' OR (lp.role='co_tenant' AND o.feature_flags->'cotenant_portal_invite'='true'::jsonb))
       ${lock ? "FOR SHARE OF lp,o" : ""}`,
    [orgId, leaseId, contactId],
  );
  return result.rows.length > 0;
}
