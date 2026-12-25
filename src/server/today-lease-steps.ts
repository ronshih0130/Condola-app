import type { LeaseStepRow } from "../lib/b3-today";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { svc } from "./db";
import { management } from "./esign/access";
import { joinedContactSql } from "./esign/create-signing-state";
import { liveSessionSql, OPEN_VERSION_SQL, signingMemberSql } from "./esign/v3";
import { FlowError } from "./errors";
import { LIVE_CONTACT_INVITE_SQL } from "./invite-card";
import { leaseHoldsHomeSql } from "./lease-last-day";
import { consentCoversCurrent } from "./consent";
import { can } from "./perms";
import { roomInviteFlagSql, roomInviteTargetSql } from "./portal-tenant-gate";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import type { Session } from "./types";

/** MGT-191-AC2: after signing, an invitation row stays until the tenant joins, for at most this long. */
const AFTER_SIGNING_DAYS = 14;

/** MGT-191-AC1: what each lease still needs before it is signed, one row per lease, and tenants who joined a room without
 * one. $1 org. The service role reads; the caller has checked who asks.
 * - Never an imported lease, nor an old active one that was never signed here (AC3).
 * - Several tenants: first whoever was never invited, then whoever has not joined; with all of them in, the main tenant.
 * - Nobody who can't be invited again for now (PLT-77-AC9), nor 簽約 while such a tenant is on the lease: that row could
 *   not be finished. The lease page says who has not joined.
 * - A paper contract that was voided makes the lease unsigned again (active, signed_at kept). One recorded or
 *   signed after that counts from its own day: signed_at keeps the first.
 * - A joined room counts as on the tenant's page (tenantRoomAssociationSql): no lease there that keeps it (leaseHoldsHomeSql), joined
 *   after their last lease there ended by the property's own calendar. A lease elsewhere says nothing: a tenant may be changing rooms. */
export const LEASE_STEPS_SQL = `WITH recorded AS MATERIALIZED (
    SELECT DISTINCT lease_id FROM lease_signatures
     WHERE org_id=$1 AND status='signed' AND signed_at > clock_timestamp() - interval '${AFTER_SIGNING_DAYS} days'
    UNION SELECT ec.lease_id FROM esign_cases ec JOIN esign_versions v ON v.case_id=ec.id
     WHERE ec.org_id=$1 AND v.completed_at > clock_timestamp() - interval '${AFTER_SIGNING_DAYS} days'
  ), asked AS MATERIALIZED (
    SELECT DISTINCT contact_id FROM invitations WHERE org_id=$1 AND kind IN ('owner','tenant')
  ), unsigned AS (
    SELECT l.id, l.org_id, l.created_at, l.esign_status='fully_signed' AS signed, concat_ws(' ', p.name, u.label, r.label) AS place
      FROM leases l JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id
      JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id
      LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
     WHERE l.org_id=$1 AND l.esign_status<>'imported' AND p.archived_at IS NULL AND u.archived_at IS NULL AND r.archived_at IS NULL
       AND l.status IN ('draft','pending_signature','active')
       AND CASE WHEN l.esign_status='fully_signed' THEN l.signed_at > clock_timestamp() - interval '${AFTER_SIGNING_DAYS} days' OR l.id IN (SELECT lease_id FROM recorded)
             ELSE l.status<>'active' OR l.signed_at IS NOT NULL END
  ), steps AS (
    SELECT CASE WHEN who.joined THEN 'sign' WHEN who.invited THEN 'join' ELSE 'invite' END AS kind,
        x.id::text AS "leaseId", NULL::text AS "targetId", who.id::text AS "contactId", who.name, x.place, NULL::text AS room,
        NOT who.joined AND NOT who.invited AND who.lapsed AS lapsed, x.created_at AS since,
        EXISTS (SELECT 1 FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
                 WHERE ec.org_id=x.org_id AND ec.lease_id=x.id AND ${OPEN_VERSION_SQL}) AS "signingOpen"
      FROM unsigned x CROSS JOIN LATERAL (
        SELECT q.*, CASE WHEN q.joined OR q.invited THEN false ELSE app.plt77_reinvite_closed(x.org_id, q.id) END AS closed FROM (
          SELECT c.id, c.display_name AS name, lp.role, lp.created_at AS added, lp.id AS party, ${joinedContactSql("c")} AS joined,
              EXISTS (SELECT 1 FROM invitations i WHERE i.org_id=c.org_id AND i.contact_id=c.id AND ${LIVE_CONTACT_INVITE_SQL}) AS invited,
              c.id IN (SELECT contact_id FROM asked) AS lapsed
            FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id
           WHERE lp.org_id=x.org_id AND lp.lease_id=x.id AND lp.role IN ('primary','co_tenant') AND c.is_tenant AND c.archived_at IS NULL) q
         ORDER BY q.joined, closed, q.invited, q.role, q.added, q.party LIMIT 1) who
     WHERE NOT who.closed AND NOT (x.signed AND who.joined)
  ), associations AS (
    SELECT i.contact_id, coalesce(i.target_unit_id, (SELECT r.unit_id FROM rooms r WHERE r.id=i.target_room_id AND r.org_id=i.org_id)) AS unit_id,
        i.target_room_id AS room_id, i.accepted_at AS at
      FROM invitations i JOIN contacts c ON c.id=i.contact_id AND c.org_id=i.org_id
     WHERE i.org_id=$1 AND i.kind='tenant' AND i.status='accepted' AND i.accepted_by=c.user_id AND ${roomInviteTargetSql("i")}
    UNION ALL
    SELECT b.contact_id, b.unit_id, b.room_id, b.bound_at
      FROM app.unit_bindings b JOIN contacts c ON c.id=b.contact_id AND c.org_id=b.org_id AND c.user_id=b.user_id
     WHERE b.org_id=$1 AND b.status='pending'
  ), arrivals AS (
    SELECT DISTINCT ON (a.contact_id, a.unit_id) coalesce(r.id, u.id) AS target, c.id AS contact, c.display_name AS name,
        concat_ws(' ', p.name, u.label, r.label) AS place, coalesce(r.label, u.label) AS room, a.at
      FROM associations a JOIN contacts c ON c.id=a.contact_id AND c.org_id=$1
      JOIN units u ON u.id=a.unit_id AND u.org_id=$1 JOIN properties p ON p.id=u.property_id AND p.org_id=u.org_id
      LEFT JOIN rooms r ON r.id=a.room_id AND r.unit_id=u.id AND r.org_id=u.org_id
     WHERE ${roomInviteFlagSql("$1::uuid")} AND c.is_tenant AND c.archived_at IS NULL
       AND p.archived_at IS NULL AND u.archived_at IS NULL AND r.archived_at IS NULL
       AND (u.rental_mode='whole_unit' OR r.id IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.org_id=u.org_id AND l.unit_id=u.id AND ${leaseHoldsHomeSql("l")}
         AND (r.id IS NULL OR l.target_room_id=r.id OR l.target_unit_id=u.id))
       -- A lease made for them here since they joined answers this row, also once it is cancelled or over (AC2). Nor for whoever still
       -- has one for this room or the whole unit; one for another room of the unit says nothing, they may be changing rooms.
       AND NOT EXISTS (SELECT 1 FROM lease_parties lp JOIN leases l ON l.id=lp.lease_id AND l.org_id=lp.org_id
         WHERE lp.org_id=$1 AND lp.contact_id=c.id AND (
           l.unit_id=u.id AND (a.at IS NULL OR l.created_at>=a.at)
           OR l.unit_id=u.id AND (r.id IS NULL OR l.target_room_id=r.id OR l.target_unit_id=u.id) AND l.status NOT IN ('ended','terminated','cancelled')
           OR l.unit_id=u.id AND (r.id IS NULL OR l.target_room_id IS NULL OR l.target_room_id=r.id) AND l.status IN ('ended','terminated') AND coalesce((a.at AT TIME ZONE p.timezone)::date
             <= coalesce(l.moved_out_on,l.terminated_on,l.end_date), true)))
     ORDER BY a.contact_id, a.unit_id, a.at DESC NULLS LAST)
  SELECT * FROM (
    SELECT 'create' AS kind, NULL::text AS "leaseId", target::text AS "targetId", contact::text AS "contactId", name, place, room,
        false AS lapsed, at AS since, false AS "signingOpen" FROM arrivals
    UNION ALL SELECT * FROM steps) x
  ORDER BY since NULLS LAST, "contactId", "leaseId" LIMIT 200`;

/** The rows on their own, for the pages of a company with custom roles; 今天's one read asks them with the signings. */
export async function readLeaseSteps(input: Session): Promise<{ state: "ready"; rows: LeaseStepRow[] } | { state: "off" }> {
  if (!management(input) || !consentCoversCurrent(input.consent ?? null)) return { state: "off" };
  try {
    const session = await guardEffectiveSession(input, "leases.edit");
    if (!management(session) || !can(session, "props.view")) return { state: "off" };
    return await svc(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", async () => {
      await assertCurrentArchiveCaller(client, session);
      if (!(await client.query(liveSessionSql("$1", "$2"), [session.sessionId, session.userId])).rowCount) return { state: "off" as const };
      const member = (await client.query<{ role: string; paused: boolean }>(signingMemberSql("$1", "$2"), [session.orgId, session.userId])).rows[0];
      if (member?.role !== session.role || member.paused) return { state: "off" as const };
      return { state: "ready" as const, rows: (await client.query<{ row: LeaseStepRow }>(`SELECT to_jsonb(s) AS row FROM (${LEASE_STEPS_SQL}) s`, [session.orgId])).rows.map(x => x.row) };
    }));
  } catch (error) {
    if (error instanceof FlowError && ["errors.forbidden", "errors.notFound"].includes(error.key)) return { state: "off" };
    throw error;
  }
}
