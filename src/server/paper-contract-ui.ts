import { guardEffectiveSession } from "./b017-custom-role-governance";
import { tx } from "./db";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** UI-only reader wiring. Call after paper admission and the corresponding authorized paper/RO-UNIT reader. */
export async function paperDateContext(input: Session): Promise<{ today: string; timezone: string } | null> {
  const session = await guardEffectiveSession(input, null);
  return tx(session.userId, async client => (await client.query<{ today: string; timezone: string }>(
    "SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text AS today, timezone FROM organizations WHERE id=$1",
    [session.orgId])).rows[0] ?? null, { orgId: session.orgId, environment: session.environment }, { readOnly: true });
}

/** Same current-lease selection as app.b092_owner_unit. Only an owner session; RLS plus paper reader remain in force. */
export async function ownerPaperLease(input: Session, unitId: string, roomId: string | null): Promise<string | null> {
  if (input.kind !== "owner" || !isUuid(unitId) || (roomId !== null && !isUuid(roomId))) return null;
  const session = await guardEffectiveSession(input, null);
  return tx(session.userId, async client => (await client.query<{ id: string }>(
    `SELECT l.id::text FROM leases l JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id
      WHERE l.org_id=$1 AND l.unit_id=$2 AND l.target_room_id IS NOT DISTINCT FROM $3::uuid
        AND l.status IN ('active','pending_signature') AND l.start_date <= (clock_timestamp() AT TIME ZONE p.timezone)::date
      ORDER BY l.start_date DESC, l.id LIMIT 1`, [session.orgId, unitId, roomId])).rows[0]?.id ?? null,
    { orgId: session.orgId, environment: session.environment }, { readOnly: true });
}
