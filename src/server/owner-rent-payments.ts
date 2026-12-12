import { guardEffectiveSession, withEffectiveReadAuthority } from "@/server/b017-custom-role-governance";
import { maybe, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import type { Session } from "./types";

export type OwnerRentPayment = { paymentId: string; date: string; amountMinor: string; currency: string; fromTenantReport: boolean };
type Rent = { versionId: string | null; count: number; date: string; payments: OwnerRentPayment[] };

/** OWN-02 / MGT-156-AC5. One all-or-nothing projection for the summary,
 * payment list and B086 open check. A pin can only narrow what is returned. */
export async function ownerRentAttribution(session: Session, id: string, versionId?: string | null) {
  session = await guardEffectiveSession(session, "stmt.view");
  if (session.kind !== "owner" || session.needsSandbox) return null;
  return tx(session.userId, async client => withEffectiveReadAuthority(client, session, "stmt.view", async () => {
    const row = await maybe<{ doc: Rent | null }>(client,
      `SELECT app.statement_document(s.id,'owner',$3,'rent') AS doc FROM public.owner_statements s
        WHERE s.id=$1 AND s.org_id=$2 AND s.status='issued'`, [id, session.orgId, session.sessionId]);
    const doc = row?.doc;
    if (!doc || (versionId !== undefined && doc.versionId !== versionId) || !doc.date ||
        !Number.isSafeInteger(doc.count) || doc.count <= 0 || doc.payments?.length !== doc.count) return null;
    return doc;
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}

export async function ownerStatementRentPayments(session: Session, id: string, versionId?: string | null) {
  return (await ownerRentAttribution(session, id, versionId))?.payments ?? null;
}
