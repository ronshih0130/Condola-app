import { roomInviteTargetSql } from "./portal-tenant-gate";
import { query } from "./db";
import { inviteBrandV3 } from "./invite-brand";
import { hashInviteToken, inviteAttemptLocked, tokenInviteLocked } from "./portal-invite";

/**
 * B-005 S1 (PLT-56-AC1, R14-ACCEPT 「身分」): what a ready owner or tenant invitation is for. Called by
 * the invite page only when the organization's brand_v3 is ON and the view is ready, so the OFF path
 * issues no statement for it (design note r3 §2.1, §6.1). Same lock checks as describeInvite; the row
 * must still be a pending, unexpired invitation of that kind, and every join is pinned to its org.
 * Returns only display places: no email, phone, contact or lease identifiers.
 */
export type InviteIdentity = { role: "tenant" | "owner"; places: string[] };

export async function describeInviteIdentity(
  token: string,
  kind: "tenant" | "owner",
  meta?: { ip: string | null },
): Promise<InviteIdentity | null> {
  try {
    if (await tokenInviteLocked(token)) return null;
    if (meta && (await inviteAttemptLocked(meta.ip))) return null;
    const hash = hashInviteToken(token);
    let rows = kind === "tenant"
      ? (await query<{ place: string }>(
        `SELECT p.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place
           FROM invitations i
           JOIN leases l ON l.id = i.lease_id AND l.org_id = i.org_id
           JOIN properties p ON p.id = l.property_id AND p.org_id = i.org_id
           JOIN units u ON u.id = l.unit_id AND u.org_id = i.org_id
           LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = i.org_id
          WHERE i.code_hash = $1 AND i.kind = 'tenant' AND i.status = 'pending' AND i.expires_at > now()`,
        [hash],
      )).rows
      : (await query<{ place: string }>(
        `SELECT p.name AS place
           FROM invitations i
           JOIN property_owners po ON po.owner_contact_id = i.contact_id AND po.org_id = i.org_id
           JOIN properties p ON p.id = po.property_id AND p.org_id = i.org_id
          WHERE i.code_hash = $1 AND i.kind = 'owner' AND i.status = 'pending' AND i.expires_at > now()
            AND p.archived_at IS NULL
          ORDER BY p.name, p.id`,
        [hash],
      )).rows;
    // Only an unresolved tenant identity can be a pre-lease target.
    if (kind === "tenant" && rows.length === 0) {
      rows = (await query<{ place: string }>(
        `SELECT concat_ws(' ',p.name,u.label,r.label) AS place
           FROM invitations i JOIN units u ON u.org_id=i.org_id
           JOIN properties p ON p.id=u.property_id AND p.org_id=u.org_id
           LEFT JOIN rooms r ON r.id=i.target_room_id AND r.org_id=u.org_id AND r.unit_id=u.id
          WHERE i.code_hash=$1 AND i.kind='tenant' AND i.status='pending' AND i.expires_at>now()
            AND (u.id=i.target_unit_id OR r.id IS NOT NULL) AND ${roomInviteTargetSql("i")}`,
        [hash],
      )).rows;
    }
    return { role: kind, places: [...new Set(rows.map((row) => row.place).filter(Boolean))] };
  } catch {
    // Presentation only: a failed read shows no identity line, never another state.
    return null;
  }
}

/**
 * B-005 S1 (PLT-56-AC7): the 3.0 answer and company name for the session organization on /consent/portal?v=3.
 * One statement, read only when the 3.0 invite flow set the marker; any failure or OFF answer → null (v2 page).
 */
export async function inviteConsentBrand(orgId: string | null | undefined): Promise<{ firm: string } | null> {
  if (!orgId) return null;
  try {
    const row = (await query<{ name: string; v2: unknown; v3: unknown }>(
      `SELECT name, feature_flags -> 'brand_v2' AS v2, feature_flags -> 'brand_v3' AS v3 FROM organizations WHERE id = $1`,
      [orgId],
    )).rows[0];
    return row && inviteBrandV3({ v2: row.v2, v3: row.v3 }) ? { firm: row.name } : null;
  } catch {
    return null;
  }
}
