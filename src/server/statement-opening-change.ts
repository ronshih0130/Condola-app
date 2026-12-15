import type { Client } from "pg";
import { FlowError } from "./errors";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { checkStatement } from "./statement-current";
import { statementOpeningComparisonRows } from "./statement-opening";
import type { Session } from "./types";

export type OpeningState = "clear" | "changed" | "unavailable";

export function blocksMonthClose(state: OpeningState, ledgerEnabled: boolean) {
  // Ron 2026-12-14 「只提示、不擋」: with owner_net_ledger OFF a changed opening is information only and does not block close.
  return state === "unavailable" || (state === "changed" && ledgerEnabled);
}

export function canInspectStatementOpenings(session: Session) {
  return session.kind === "staff" && !session.needsSandbox &&
    (session.role === "admin" || session.role === "accountant") && can(session, "stmt.view");
}

/** D9 / MGT-27. Call within the authorized staff transaction and its snapshot.
 * Keep the immediate predecessor even when its current document is refused. */
export async function openingChecksOn(client: Client, session: Session, scope: { ids: string[] } | { month: string }): Promise<Map<string, OpeningState>> {
  if (session.kind !== "staff" || session.needsSandbox || (session.role !== "admin" && session.role !== "accountant") ||
      ![session.orgId, session.sessionId].every(isUuid)) throw new FlowError("errors.forbidden");
  if ("ids" in scope && scope.ids.length === 0) return new Map();
  const { rows } = await statementOpeningComparisonRows(client, session.orgId, session.sessionId,
    "ids" in scope ? scope.ids : null, "month" in scope ? scope.month + "-01" : null);
  if (!rows[0]?.admitted) throw new FlowError("errors.forbidden");
  if (!rows[0].bypass) {
    if ("ids" in scope) return new Map(scope.ids.map(id => [id, "unavailable"]));
    throw new FlowError("errors.closeStatementOpeningUnavailable");
  }
  const checks = new Map<string, OpeningState>();
  for (const { id, prior_id, subject_doc, prior_doc } of rows) {
    if (id === null) continue;
    if (!subject_doc || (prior_id !== null && !prior_doc)) {
      checks.set(id, "unavailable");
      continue;
    }
    try {
      const subject = checkStatement(subject_doc, false, session);
      const matches = !prior_doc ||
        BigInt(subject.opening) === BigInt(checkStatement(prior_doc, false, session).closing);
      checks.set(id, matches ? "clear" : "changed");
    } catch (error) {
      if (!(error instanceof FlowError)) throw error;
      checks.set(id, "unavailable");
    }
  }
  return checks;
}
