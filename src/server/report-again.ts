import { tenantRepairView } from "./b090-tenant-lease-repair";
import type { RepairDraft } from "./b088-visit-rules";
import { tenantRepairs } from "./queries";
import type { Session } from "./types";

const DAY = 24 * 60 * 60 * 1000;

/**
 * The 4.0 form sends a report again after its answer was lost. If the first try was saved, createTicket refuses the second one
 * (its request id already belongs to a repair) and nothing is written; this finds that first repair, so the tenant hears that it
 * was sent and its photos have somewhere to go. It reads only what the tenant's own repair page reads: a repair of theirs on that
 * lease, with the same words, of the last day.
 */
export async function findSentReport(session: Session, leaseId: string, draft: RepairDraft,
  deps: { repairs?: typeof tenantRepairs; open?: typeof tenantRepairView; now?: number } = {}): Promise<string | null> {
  const title = draft.title.trim(), description = draft.description.trim(), since = (deps.now ?? Date.now()) - DAY;
  if (session.kind !== "tenant" || !title) return null;
  const mine = await (deps.repairs ?? tenantRepairs)(session, leaseId); // newest first
  for (const { id } of mine.filter(repair => repair.title === title && Date.parse(repair.created_at) > since)) {
    const view = await (deps.open ?? tenantRepairView)(session, leaseId, id);
    if (view.state === "progress" && (view.repair.description ?? "") === description) return id;
  }
  return null;
}
