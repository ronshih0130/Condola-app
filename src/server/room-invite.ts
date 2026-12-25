import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { svc, query } from "./db";
import { assertStaff, type Session } from "./types";
import { roomInviteEnabledOn, roomInviteFlagSql, roomInviteTargetSql } from "./portal-tenant-gate";
import { maskInviteEmail } from "../lib/invite-mask";
import { inviteStoredEmail } from "./portal-invite";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Spec-Change: MGT-172 — the B017 inventory pins this flag-only metadata probe.
/** Metadata failure keeps legacy lease creation unchanged. Never infer enabled from a
 * failed lookup. The write transaction must recheck if this probe succeeds. */
export async function roomInviteEnabledForOrg(orgId: string, onFailure: "off" | "throw" = "off") {
  try {
    const result=await query<{enabled:boolean}>(`SELECT ${roomInviteFlagSql("$1::uuid")} AS enabled`,[orgId]);
    return result.rows[0]?.enabled===true;
  } catch (error) {
    if (onFailure === "throw") throw error; // MGT-193-AC1: this reader must tell "off" from "could not be read"
    return false;
  }
}

export type RoomInviteRow =
  | { state: "pending"; inviteId: string; contactId: string; name: string; invitedAt: string; maskedEmail: string }
  | { state: "joined"; contactId: string; name: string; joinedAt?: string };

type Row = { state: "pending" | "joined"; invitation_id: string | null; contact_id: string; name: string; invited_at: Date | null; email: string | null; joined_at?: Date | null; target?: string };

export const ROOM_INVITE_STATE_SQL = `WITH target AS (
      SELECT u.id AS unit_id, r.id AS room_id
      FROM public.units u JOIN public.properties p ON p.org_id=u.org_id AND p.id=u.property_id
      LEFT JOIN public.rooms r ON r.org_id=u.org_id AND r.unit_id=u.id AND r.id=$2
      WHERE u.org_id=$1 AND u.archived_at IS NULL AND p.archived_at IS NULL
        AND ((u.id=$2 AND u.rental_mode='whole_unit') OR (r.id=$2 AND r.archived_at IS NULL AND u.rental_mode='by_room'))
    ), candidates AS (
      SELECT CASE WHEN i.status='pending' THEN 'pending' ELSE 'joined' END AS state,
        i.id AS invitation_id,c.id AS contact_id,c.display_name AS name,i.created_at AS invited_at,i.email::text AS email,i.accepted_at AS joined_at
      FROM public.invitations i JOIN public.contacts c ON c.org_id=i.org_id AND c.id=i.contact_id
      CROSS JOIN target t
      WHERE i.org_id=$1 AND i.kind='tenant' AND c.is_tenant AND c.archived_at IS NULL
        AND (i.target_room_id=t.room_id OR (t.room_id IS NULL AND i.target_unit_id=t.unit_id))
        AND ${roomInviteTargetSql("i")}
        AND ((i.status='pending' AND i.expires_at>clock_timestamp()) OR
          (i.status='accepted' AND i.accepted_by=c.user_id))
      UNION ALL
      SELECT 'joined',NULL,c.id,c.display_name,NULL,NULL,b.bound_at
      FROM app.unit_bindings b JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.contact_id AND c.user_id=b.user_id
      JOIN target t ON t.unit_id=b.unit_id
      WHERE b.org_id=$1 AND b.status IN ('pending','lease_linked') AND (b.room_id IS NULL OR b.room_id=t.room_id) AND c.is_tenant AND c.archived_at IS NULL
      UNION ALL
      SELECT 'joined',NULL,c.id,c.display_name,NULL,NULL,NULL::timestamptz
      FROM target t CROSS JOIN LATERAL app.mgt172_unit_qr_joined($1,t.unit_id) a
      JOIN public.contacts c ON c.org_id=$1 AND c.id=a.contact_id
      WHERE c.is_tenant AND c.archived_at IS NULL
    )
    SELECT DISTINCT ON (q.contact_id) q.* FROM candidates q CROSS JOIN target t
      WHERE q.state='pending' OR NOT EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
        WHERE lp.org_id=$1 AND lp.contact_id=q.contact_id
          AND l.status NOT IN ('ended','terminated','cancelled')
          AND l.unit_id=t.unit_id)
      ORDER BY q.contact_id, q.state DESC, q.invited_at DESC NULLS LAST`;

/** The leases `l` of one room or whole unit. */
export const OWN_LEASE_SQL = (target: string) => `${target} IN (l.target_room_id,l.target_unit_id)`;
/** For a row `q` of ROOM_INVITE_STATE_SQL: whoever lived there before isn't the next tenant. there: which leases `l` are meant, all of the unit while a
 * former lease is still active, and once the nightly job has ended it the room's own. Nobody has lived there by a cancelled one. */
export const nextTenantSql = (q: string, there: string) => `(${q}.state='pending' OR NOT EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
         JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
       WHERE lp.org_id=$1 AND lp.contact_id=${q}.contact_id AND l.status<>'cancelled' AND (${there}) AND (${q}.joined_at IS NULL OR l.created_at>=${q}.joined_at
         OR (${q}.joined_at AT TIME ZONE p.timezone)::date<=coalesce(l.moved_out_on,l.terminated_on,l.end_date))))`;
/** Many rooms in one statement, each by the same rule as one alone. */
const roomsInvitesSql = (there: string) => `SELECT t.id::text AS target,q.* FROM unnest($2::uuid[]) t(id) CROSS JOIN LATERAL (${ROOM_INVITE_STATE_SQL.replaceAll("$2", "t.id")}) q
  WHERE ${nextTenantSql("q", there)}`;
/** The rooms whose tenant has left (MGT-231-AC4). */
const LEFT_ROOMS_INVITES_SQL = roomsInvitesSql("l.unit_id=coalesce((SELECT r.unit_id FROM public.rooms r WHERE r.org_id=$1 AND r.id=t.id),t.id)");
const FREE_ROOMS_INVITES_SQL = roomsInvitesSql(OWN_LEASE_SQL("t.id"));
const FREE_ROOM_INVITES_SQL = `SELECT q.* FROM (${ROOM_INVITE_STATE_SQL}) q WHERE ${nextTenantSql("q", OWN_LEASE_SQL("$2"))}`;

/** AC3/AC4: staff-only projection. Old bindings are read only; no unit secret is used.
 * All service-role reads are bounded by the selected org and the admitted target.
 * Return no raw addresses, phone, login identifiers or secret. */
export async function readRoomInviteState(session: Session, targetId: string, includeJoinedAt = false): Promise<RoomInviteRow[] | null> {
  if (typeof targetId !== "string") return null;
  const rows = await readInvites(session, FREE_ROOM_INVITES_SQL, targetId, includeJoinedAt);
  return rows && rows.map(row => row.invite);
}
/** The same for all free rooms of a home, by room and on one connection. */
export async function readFreeRoomInvites(session: Session, targetIds: string[], includeJoinedAt = false): Promise<Map<string, RoomInviteRow[]> | null> {
  return byRoom(targetIds, await readInvites(session, FREE_ROOMS_INVITES_SQL, targetIds, includeJoinedAt));
}
/** The same for rooms whose tenant has left: by room, never whoever lived there before. */
export async function readLeftRoomInvites(session: Session, targetIds: string[], includeJoinedAt = false): Promise<Map<string, RoomInviteRow[]> | null> {
  return byRoom(targetIds, await readInvites(session, LEFT_ROOMS_INVITES_SQL, targetIds, includeJoinedAt));
}
const byRoom = (targetIds: string[], rows: Awaited<ReturnType<typeof readInvites>>) =>
  rows && new Map(targetIds.map(id => [id, rows.filter(row => row.target === id).map(row => row.invite)]));
async function readInvites(session: Session, sql: string, target: string | string[], includeJoinedAt: boolean): Promise<{ target?: string; invite: RoomInviteRow }[] | null> {
  if (session.kind !== "staff" || !["admin", "manager"].includes(session.role ?? "")) return null;
  session = await guardEffectiveSession(session, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  if (!await roomInviteEnabledForOrg(session.orgId)) return null;
  if (![target].flat().every(id => uuid.test(id))) return null;
  return svc(session.userId, async c => withEffectiveAuthority(c, session, "leases.edit", async () => {
    if (!await roomInviteEnabledOn(c, session.orgId)) return null;
    await assertCurrentArchiveCaller(c, session);
    const { rows } = await c.query<Row>(sql, [session.orgId,target]);
    return rows.map(row => ({ target: row.target, invite: row.state === "pending" && row.invitation_id && row.invited_at
      ? { state: "pending" as const, inviteId: row.invitation_id, contactId: row.contact_id, name: row.name,
          invitedAt: row.invited_at.toISOString(), maskedEmail: maskInviteEmail(inviteStoredEmail(row.email) ?? "") }
      : { state: "joined" as const, contactId: row.contact_id, name: row.name, ...(includeJoinedAt && row.joined_at ? {joinedAt:row.joined_at.toISOString()} : {}) } }));
  }));
}

/** AC5: within the new lease transaction and contact advisory lock. A live link, including
 * its token secret and creation time, is kept intact. Signing phase binds its version later. */
export async function handOverRoomInviteOn(c: Pick<Client, "query">, orgId: string, leaseId: string, contactId: string) {
  const { rows } = await c.query<{ id: string }>(`UPDATE public.invitations i
      SET lease_id=l.id,target_room_id=NULL,target_unit_id=NULL
      FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
      WHERE i.org_id=$1 AND l.org_id=i.org_id AND l.id=$2 AND lp.contact_id=$3 AND i.contact_id=lp.contact_id
        AND lp.role IN ('primary','co_tenant') AND i.kind='tenant' AND i.status='pending'
        AND i.expires_at>clock_timestamp() AND ${roomInviteTargetSql("i")}
        AND (i.target_room_id=l.target_room_id OR i.target_unit_id=l.target_unit_id)
      RETURNING i.id`, [orgId,leaseId,contactId]);
  return rows[0]?.id ?? null;
}
