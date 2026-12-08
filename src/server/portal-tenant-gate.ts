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

/** MGT-172: caller passes only a trusted SQL org expression, never request input. */
export function roomInviteFlagSql(org: string): string {
  return `EXISTS (
    SELECT 1 FROM public.organizations ro CROSS JOIN public.platform_settings rs
    WHERE ro.id=${org} AND rs.key='room_invite_v1'
      AND clock_timestamp() < '2027-02-01T08:00:00Z'::timestamptz
      AND ro.feature_flags->'room_invite_v1'='true'::jsonb
      AND rs.value->'enabled'='true'::jsonb
      AND jsonb_typeof(rs.value->'allowed_org_ids')='array'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(rs.value->'allowed_org_ids')='array' THEN rs.value->'allowed_org_ids' ELSE '[]'::jsonb END
      ) item WHERE jsonb_typeof(item)<>'string' OR trim(both '"' from item::text) !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$')
      AND rs.value->'allowed_org_ids' @> jsonb_build_array(ro.id::text)
  )`;
}

export async function roomInviteEnabledOn(c: Pick<Client, "query">, orgId: string): Promise<boolean> {
  const result = await c.query<{ enabled: boolean }>(`SELECT ${roomInviteFlagSql("$1::uuid")} AS enabled`, [orgId]);
  return result.rows[0]?.enabled === true;
}

/** Call as service_role/owner only, holding both rollout rows to commit. */
export async function lockRoomInviteFlagOn(c: Pick<Client, "query">, orgId: string): Promise<boolean> {
  await c.query("SELECT key FROM platform_settings WHERE key='room_invite_v1' FOR SHARE");
  await c.query("SELECT id FROM organizations WHERE id=$1 FOR SHARE",[orgId]);
  return roomInviteEnabledOn(c,orgId);
}

/** The target and company are read from the persisted invitation. No unit QR secret is involved. */
export function roomInviteTargetSql(i: string): string {
  return `(${i}.lease_id IS NULL AND ${roomInviteFlagSql(`${i}.org_id`)} AND EXISTS (
    SELECT 1 FROM public.units u JOIN public.properties p ON p.org_id=u.org_id AND p.id=u.property_id
    LEFT JOIN public.rooms r ON r.org_id=u.org_id AND r.unit_id=u.id AND r.id=${i}.target_room_id
    WHERE u.org_id=${i}.org_id AND u.archived_at IS NULL AND p.archived_at IS NULL
      AND ((u.id=${i}.target_unit_id AND u.rental_mode='whole_unit')
        OR (r.id IS NOT NULL AND r.archived_at IS NULL AND u.rental_mode='by_room'))
  ))`;
}

export async function roomInviteTargetAllowedOn(
  c: Pick<Client, "query">, orgId: string, invitationId: string, contactId: string, lock = false,
): Promise<boolean> {
  if (lock && !await lockRoomInviteFlagOn(c,orgId)) return false;
  const result = await c.query(`SELECT 1 FROM public.invitations i WHERE i.org_id=$1 AND i.id=$2 AND i.contact_id=$3
    AND i.kind='tenant' AND i.status='pending' AND i.expires_at>clock_timestamp()
    AND ${roomInviteTargetSql("i")}`, [orgId, invitationId, contactId]);
  return result.rows.length > 0;
}

export async function portalTenantPartyAllowedOn(
  c: Pick<Client, "query">, orgId: string, leaseId: string | null | undefined, contactId: string, lock = false,
  lockFlag: () => Promise<boolean> = () => lockPortalCotenantFlagOn(c, orgId),
  invitationId?: string | null,
): Promise<boolean> {
  if (!leaseId) return invitationId ? roomInviteTargetAllowedOn(c, orgId, invitationId, contactId, lock) : false;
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
