import { guardEffectiveSession } from "./b017-custom-role-governance";
import { svc } from "./db";
import { tenantLeases } from "./queries";
import type { Session } from "./types";

/**
 * TEN-63-AC3: the lease a signing belongs to, and its company, only when it is one of the reader's own leases (the lease picker's list).
 * "Not yours" and "does not exist" are the same null. Nothing is written.
 */
export async function signingMailLease(session: Session, ids: { caseId: string; versionId: string }): Promise<{ leaseId: string; orgId: string } | null> {
  if (session.kind !== "tenant") return null;
  const own = await tenantLeases(session);
  if (!own.length) return null;
  const row = (await svc(session.userId, c => c.query<{ lease_id: string; org_id: string }>(
    `SELECT ec.lease_id::text, ec.org_id::text FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
      WHERE v.id=$1 AND ec.id=$2 AND v.state->>'v3'='true'
        AND (ec.lease_id, ec.org_id) IN (SELECT * FROM unnest($3::uuid[], $4::uuid[]))`,
    [ids.versionId, ids.caseId, own.map(lease => lease.lease_id), own.map(lease => lease.org_id)]))).rows[0];
  return row ? { leaseId: row.lease_id, orgId: row.org_id } : null;
}

/**
 * OWN-37-AC1: the same for an owner, across every company they joined: only a property they own today. One query either way;
 * "not yours" and "does not exist" are the same null. Nothing is written.
 */
export async function signingMailOwnerLease(session: Session, ids: { caseId: string; versionId: string }): Promise<{ leaseId: string; orgId: string } | null> {
  if (session.kind !== "owner") return null;
  session = await guardEffectiveSession(session, null);
  const row = (await svc(session.userId, c => c.query<{ lease_id: string; org_id: string }>(
    `SELECT ec.lease_id::text, ec.org_id::text FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
       JOIN organizations o ON o.id=ec.org_id JOIN leases l ON l.id=ec.lease_id AND l.org_id=ec.org_id
      WHERE v.id=$1 AND ec.id=$2 AND v.state->>'v3'='true'
        AND EXISTS (SELECT 1 FROM property_owners po JOIN contacts pc ON pc.id=po.owner_contact_id AND pc.org_id=po.org_id
          WHERE po.org_id=l.org_id AND po.property_id=l.property_id AND pc.user_id=$3 AND pc.is_owner AND pc.archived_at IS NULL
            AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
            AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date))`,
    [ids.versionId, ids.caseId, session.userId]))).rows[0];
  return row ? { leaseId: row.lease_id, orgId: row.org_id } : null;
}
