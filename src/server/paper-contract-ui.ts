import { guardEffectiveSession } from "./b017-custom-role-governance";
import { tx } from "./db";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** UI-only reader wiring. Call after paper admission and the corresponding authorized paper/RO-UNIT reader. */
export async function paperDateContext(input: Session, permission: "leases.edit" | null = null): Promise<{ today: string; timezone: string } | null> {
  if (permission === "leases.edit") return readPaperDates(await guardEffectiveSession(input, "leases.edit"));
  return readPaperDates(await guardEffectiveSession(input, null));
}
function readPaperDates(session: Session) {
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

/**
 * MGT-158-AC26 (B-126) 匯入日: the org-local day an imported lease was written. There is no import-date column; the only
 * writer of esign_status 'imported' is the bulk import (import-batch.ts insertLeases), which inserts the lease row inside
 * the import transaction, so leases.created_at (DEFAULT now()) is the import time. null when the lease is not imported.
 * P-ADM / P-MGR only (the 簽約 card's readers); RLS and the session org stay in force.
 */
export async function importedLeaseDay(input: Session, leaseId: string, permission: "leases.edit" | null = null): Promise<string | null> {
  if (input.kind !== "staff" || (input.role !== "admin" && input.role !== "manager") || !isUuid(leaseId)) return null;
  if (permission === "leases.edit") return readImportedDay(await guardEffectiveSession(input, "leases.edit"), leaseId);
  return readImportedDay(await guardEffectiveSession(input, null), leaseId);
}
function readImportedDay(session: Session, leaseId: string) {
  return tx(session.userId, async client => (await client.query<{ day: string }>(
    `SELECT (l.created_at AT TIME ZONE o.timezone)::date::text AS day
       FROM leases l JOIN organizations o ON o.id=l.org_id
      WHERE l.org_id=$1 AND l.id=$2 AND l.esign_status='imported'`, [session.orgId, leaseId])).rows[0]?.day ?? null,
    { orgId: session.orgId, environment: session.environment }, { readOnly: true });
}
