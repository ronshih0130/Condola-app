import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { tenantOverviewEnabledForOrg } from "./b3-tenant-one";
import { svc } from "./db";
import { leaseHoldsHomeSql } from "./lease-last-day";
import { loadOrgCountry } from "./org-country";
import { can } from "./perms";
import { roomInviteEnabledOn } from "./portal-tenant-gate";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { ROOM_INVITE_STATE_SQL } from "./room-invite";
import type { Session } from "./types";

/** tenantPage: this person's page can be opened, as on the room's row. */
export type NextTenant = { people: { contactId: string; name: string; state: "pending" | "joined"; tenantPage: boolean }[]; callingCode: string };

/** Whoever is invited to the room or joined it, and has had no lease there since: those who lived there before don't count. */
const NEXT_TENANT_SQL = `SELECT s.leaving, coalesce((SELECT jsonb_agg(jsonb_build_object('contactId',q.contact_id,'name',q.name,'state',q.state) ORDER BY q.name,q.contact_id)
      FROM (${ROOM_INVITE_STATE_SQL}) q
     WHERE q.state='pending' OR NOT EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
         JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
       WHERE lp.org_id=$1 AND lp.contact_id=q.contact_id AND l.unit_id=s.unit_id AND (q.joined_at IS NULL OR l.created_at>=q.joined_at
         OR (q.joined_at AT TIME ZONE p.timezone)::date<=coalesce(l.moved_out_on,l.terminated_on,l.end_date)))),'[]'::jsonb) AS people
  FROM (SELECT u.id AS unit_id, count(l.id)>0 AND count(l.id) FILTER (WHERE ${leaseHoldsHomeSql("l")})=0 AS leaving
      FROM public.units u LEFT JOIN public.rooms r ON r.org_id=u.org_id AND r.unit_id=u.id AND r.id=$2
      LEFT JOIN public.leases l ON l.org_id=u.org_id AND l.unit_id=u.id AND l.status NOT IN ('ended','terminated','cancelled')
        AND (r.id IS NULL OR l.target_room_id=r.id OR l.target_unit_id=u.id)
     WHERE u.org_id=$1 AND (u.id=$2 OR r.id=$2) GROUP BY u.id) s`;

/**
 * MGT-191 with MGT-202-AC5b: the room's page while a lease there has a recorded move-out day, past or ahead, and no other lease follows.
 * null: nothing to offer. The room's row keeps showing the lease; without a recorded day there is nothing here.
 */
export async function readNextTenant(session: Session, targetId: string): Promise<NextTenant | null> {
  if (session.kind !== "staff" || !["admin", "manager"].includes(session.role ?? "") || !can(session, "leases.edit")) return null;
  session = await guardEffectiveSession(session, "leases.edit");
  if (!["admin", "manager"].includes(session.role ?? "") || !can(session, "leases.edit")) return null;
  const found = await svc(session.userId, client => withEffectiveAuthority(client, session, "leases.edit", async () => {
    await assertCurrentArchiveCaller(client, session);
    if (!await roomInviteEnabledOn(client, session.orgId)) return null;
    return (await client.query<{ leaving: boolean; people: Omit<NextTenant["people"][number], "tenantPage">[] }>(NEXT_TENANT_SQL, [session.orgId, targetId])).rows[0] ?? null;
  }), { readOnly: true });
  if (!found?.leaving) return null;
  const overview = session.locale === "zh-TW" && await tenantOverviewEnabledForOrg(session.orgId);
  return { people: found.people.map(person => ({ ...person, tenantPage: person.state === "joined" || overview })), callingCode: (await loadOrgCountry(session.orgId)).callingCode };
}
