import { tx } from "./db";
import { isUuid } from "./repair-rules";
import type { RepairDraft } from "./b088-visit-rules";
import type { Session } from "./types";

/**
 * The 4.0 form sends a report again after its answer was lost. If the first try was saved, createTicket refuses the second one
 * (its request id already belongs to a repair) and nothing is written; this finds that first repair, so the tenant hears that it
 * was sent and its photos have somewhere to go. Only the tenant's own report on that lease, with the same words, of the last day.
 */
export async function findSentReport(session: Session, leaseId: string, draft: RepairDraft): Promise<string | null> {
  if (session.kind !== "tenant" || !isUuid(leaseId) || !draft.title.trim()) return null;
  return tx(session.userId, async client => (await client.query<{ id: string }>(
    `SELECT id::text FROM maintenance_tickets WHERE lease_id=$1 AND reported_by_user=$2 AND title=$3 AND description=$4
        AND created_at > now() - interval '1 day' ORDER BY created_at DESC LIMIT 1`,
    [leaseId, session.userId, draft.title.trim(), draft.description.trim()])).rows[0]?.id ?? null);
}
