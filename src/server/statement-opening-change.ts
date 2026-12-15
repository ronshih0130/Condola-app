import type { Client } from "pg";
import { FlowError } from "./errors";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { checkStatement, type Figures } from "./statement-current";
import type { Session } from "./types";

export type OpeningState = "clear" | "changed" | "unavailable";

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
  const { rows } = await client.query<{ id: string; prior_id: string | null; subject_doc: Figures; prior_doc: Figures }>(
    `SELECT s.id::text, p.id::text AS prior_id,
            app.statement_document(s.id, 'staff', $2, 'list') AS subject_doc,
            CASE WHEN p.id IS NOT NULL THEN app.statement_document(p.id, 'staff', $2, 'list') END AS prior_doc
       FROM public.owner_statements s
       LEFT JOIN LATERAL (
         SELECT p.id FROM public.owner_statements p
          WHERE p.org_id=s.org_id AND p.owner_contact_id=s.owner_contact_id AND p.currency=s.currency
            AND p.status='issued' AND p.period_end<s.period_start
          ORDER BY p.period_end DESC, p.id DESC LIMIT 1
       ) p ON true
      WHERE s.org_id=$1 AND s.status='issued'
        AND ($3::uuid[] IS NULL OR s.id=ANY($3::uuid[]))
        AND ($4::date IS NULL OR s.period_start=$4::date)
      ORDER BY s.id`,
    [session.orgId, session.sessionId, "ids" in scope ? scope.ids : null, "month" in scope ? scope.month + "-01" : null],
  );
  const checks = new Map<string, OpeningState>();
  for (const { id, prior_id, subject_doc, prior_doc } of rows) {
    try {
      const subject = checkStatement(subject_doc, false, session);
      const matches = prior_id === null ||
        BigInt(subject.opening) === BigInt(checkStatement(prior_doc, false, session).closing);
      checks.set(id, matches ? "clear" : "changed");
    } catch (error) {
      if (!(error instanceof FlowError)) throw error;
      checks.set(id, "unavailable");
    }
  }
  return checks;
}
