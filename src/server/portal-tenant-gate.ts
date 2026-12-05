import type { Client } from "pg";

/** #324: only the exact current primary party, or a co-tenant in an explicitly enabled organization.
 * A missing/malformed flag is OFF. Query failures propagate so the caller's transaction rolls back.
 * For business writes, lock the selected party and org flag row through the transaction. */
export async function lockPortalCotenantFlagOn(c: Pick<Client, "query">, orgId: string): Promise<boolean> {
  const result = await c.query<{ enabled: boolean }>(
    `SELECT (feature_flags->'cotenant_portal_invite'='true'::jsonb) IS TRUE AS enabled
       FROM organizations WHERE id=$1 FOR SHARE`, [orgId],
  );
  return result.rows[0]?.enabled === true;
}

export async function portalTenantPartyAllowedOn(
  c: Pick<Client, "query">, orgId: string, leaseId: string | null | undefined, contactId: string, lock = false,
  lockFlag: () => Promise<boolean> = () => lockPortalCotenantFlagOn(c, orgId),
): Promise<boolean> {
  if (!leaseId) return false;
  if (lock) {
    // Preserve the authenticated party lock: locking the joined organization
    // row also invokes its admin-only UPDATE policy, which denies managers.
    const parties = await c.query<{ role: string }>(
      `SELECT lp.role FROM lease_parties lp WHERE lp.org_id=$1 AND lp.lease_id=$2
         AND lp.contact_id=$3 AND lp.role IN ('primary','co_tenant') FOR SHARE OF lp`,
      [orgId, leaseId, contactId],
    );
    if (parties.rows.some(row => row.role === "primary")) return true;
    if (!parties.rows.some(row => row.role === "co_tenant")) return false;
    // Only the co-tenant decision needs the strict flag pinned to COMMIT.
    return lockFlag();
  }
  const result = await c.query(
    `SELECT 1 FROM lease_parties lp JOIN organizations o ON o.id=lp.org_id
       WHERE lp.org_id=$1 AND lp.lease_id=$2 AND lp.contact_id=$3
         AND (lp.role='primary' OR (lp.role='co_tenant' AND o.feature_flags->'cotenant_portal_invite'='true'::jsonb))`,
    [orgId, leaseId, contactId],
  );
  return result.rows.length > 0;
}
