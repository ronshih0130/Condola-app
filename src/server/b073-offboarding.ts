import type { Client } from "pg";
import { FlowError } from "./errors";
import { can } from "./perms";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { admitTicketArchiveAncestry } from "./record-archive-admission";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

// MGT-134, Ron 2026-12-04: one maintenance recipient for open repairs;
// billing ownership must be resolved separately by an admin. Never move billing here.
export const OPEN_HANDOVER_REPAIRS = `t.status NOT IN ('closed','cancelled')
 AND EXISTS (SELECT 1 FROM properties p WHERE p.org_id=t.org_id AND p.id=t.property_id AND p.archived_at IS NULL)
 AND (t.unit_id IS NULL OR EXISTS (SELECT 1 FROM units u WHERE u.org_id=t.org_id AND u.id=t.unit_id AND u.archived_at IS NULL))
 AND (t.room_id IS NULL OR EXISTS (SELECT 1 FROM rooms r WHERE r.org_id=t.org_id AND r.id=t.room_id AND r.archived_at IS NULL))`;

export type OffboardingFacts = { billingOwner: boolean; openRepairs: number };
type Candidate = { memberId: string | null; name: string; role: string; status: string };
export function handoverTargets(rows: readonly Candidate[], leavingId: string | null) {
  return rows.flatMap(row => row.memberId && row.memberId !== leavingId && row.role === "maintenance" && row.status === "active"
    ? [{ id: row.memberId, name: row.name }] : []);
}
export function offboardingBlock(facts: OffboardingFacts) {
  return facts.billingOwner ? (facts.openRepairs ? "errors.offboardingBillingAndRepairs" : "errors.forbidden") : null;
}

/** MGT-134: assignment writers and deactivation use the same org/member-scoped fence.
 * Try-lock avoids inversions with B-017 authority/seat locks. A busy writer
 * fails closed; the caller can retry in a fresh transaction. */
export async function lockRepairAssignment(client: Pick<Client, "query">, orgId: string, memberId: string) {
  const result = await client.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_xact_lock(hashtextextended('condola:repair-assignment:' || $1::uuid::text || ':' || $2::uuid::text,0)) AS locked", [orgId, memberId]);
  if (!result.rows[0]?.locked) throw new FlowError("errors.forbidden");
}

/** Caller owns the deactivation transaction and its existing authority checks.
 * Lock/re-read responsibility and recipient before changing any assignment. */
export async function handoverBeforeDeactivate(client: Pick<Client, "query">, session: Session, memberId: string, targetId?: string) {
  await lockRepairAssignment(client, session.orgId, memberId);
  const member = (await client.query<{ is_billing_owner: boolean }>(
    "SELECT is_billing_owner FROM org_members WHERE org_id = $1 AND id = $2 FOR UPDATE", [session.orgId, memberId])).rows[0];
  if (!member) throw new FlowError("errors.notFound");
  const tickets = (await client.query<{ id: string }>(
    `SELECT t.id::text FROM maintenance_tickets t WHERE t.org_id=$1 AND t.assigned_member_id=$2 AND ${OPEN_HANDOVER_REPAIRS} ORDER BY t.id`,
    [session.orgId, memberId])).rows;
  const block = offboardingBlock({ billingOwner: member.is_billing_owner, openRepairs: tickets.length });
  if (block) throw new FlowError(block);
  if (!tickets.length) return false;
  // A custom admin without the repair permission may not gain it via offboarding.
  if (!can(session, "tickets.update")) throw new FlowError("errors.forbidden");
  if (!targetId || !isUuid(targetId) || targetId === memberId) throw new FlowError("errors.required");
  const recipient = (await client.query(
    "SELECT id FROM org_members WHERE org_id=$1 AND id=$2 AND id<>$3 AND status='active' AND role='maintenance' AND NOT app.b056_member_paused(org_id,user_id) FOR UPDATE",
    [session.orgId, targetId, memberId])).rows[0];
  if (!recipient) throw new FlowError("errors.notFound");
  await assertCurrentArchiveCaller(client, session);
  // Archive admission precedes physical ticket locks (the shared archive lock order).
  for (const ticket of tickets) await admitTicketArchiveAncestry(client, session.orgId, ticket.id);
  const locked = (await client.query<{ id: string }>(
    `SELECT t.id::text FROM maintenance_tickets t WHERE t.org_id=$1 AND t.assigned_member_id=$2 AND ${OPEN_HANDOVER_REPAIRS} ORDER BY t.id FOR UPDATE OF t`,
    [session.orgId, memberId])).rows;
  if (locked.length !== tickets.length || locked.some((row, index) => row.id !== tickets[index].id)) throw new FlowError("errors.forbidden");
  // Transfer only the existing internal responsibility. A vendor job, including
  // its lifecycle and approvals, is unchanged by this offboarding operation.
  for (const ticket of locked) {
    const updated = await client.query(`UPDATE maintenance_tickets t SET assigned_member_id=$3
      WHERE t.org_id=$1 AND t.assigned_member_id=$2 AND t.id=$4 AND ${OPEN_HANDOVER_REPAIRS}`,
      [session.orgId, memberId, targetId, ticket.id]);
    if (updated.rowCount !== 1) throw new FlowError("errors.forbidden");
  }
  await assertCurrentArchiveCaller(client, session);
  return true;
}
