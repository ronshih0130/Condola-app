import { svc } from "./db";
import { tenantLeases } from "./queries";
import type { Session } from "./types";

/**
 * TEN-63-AC3: the lease a signing belongs to, only when it is one of the reader's own leases (the lease picker's list).
 * "Not yours" and "does not exist" are the same null. Nothing is written.
 */
export async function signingMailLease(session: Session, ids: { caseId: string; versionId: string }): Promise<string | null> {
  if (session.kind !== "tenant") return null;
  const own = await tenantLeases(session);
  if (!own.length) return null;
  const row = (await svc(session.userId, c => c.query<{ lease_id: string }>(
    `SELECT ec.lease_id::text FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
      WHERE v.id=$1 AND ec.id=$2 AND v.state->>'v3'='true'
        AND (ec.lease_id, ec.org_id) IN (SELECT * FROM unnest($3::uuid[], $4::uuid[]))`,
    [ids.versionId, ids.caseId, own.map(lease => lease.lease_id), own.map(lease => lease.org_id)]))).rows[0];
  return row?.lease_id ?? null;
}
