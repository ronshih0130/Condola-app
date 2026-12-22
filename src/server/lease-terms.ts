import { createHash } from "node:crypto";
import type { Client } from "pg";
import { asService } from "./b109b-run-split";
import { SIGNING_TERMS_SQL } from "./esign/lease-terms";
import { SIGNING_OPEN_SQL } from "./portal-invite";

type UnfinishedSigning = { id: string; caseId: string; status: string; open: boolean; signed: number; image: boolean; invitations: string[] };

// Only the fingerprint and warning go to the form. Rebuild from the locked rows,
// never let an input choose which version or invitation to invalidate.
export function voidEditOffer(preparedTerms: string, versions: UnfinishedSigning[]) {
  if (!versions.length) return;
  const signing = createHash("sha256").update(JSON.stringify([preparedTerms, versions])).digest("hex");
  return { signing, invited: versions.some(v => v.invitations.length > 0) };
}

/** MGT-188. Only after admitting this lease. Repeat after taking its write lock,
 * in a fresh statement so an invoice or signature committed during the wait counts.
 * S3b writes the recording audit and activates the lease in the same transaction.
 * Its private contract tables are gateway-only, even for service_role. */
export async function leaseTermsFactsOn(client: Client, orgId: string, leaseId: string) {
  const facts = await asService(client, async () => (await client.query<{
    locked: boolean; signedBefore: boolean; signatures: number; preparedTerms: string; versions: UnfinishedSigning[];
  }>(`WITH versions AS (
        SELECT v.id, v.case_id AS "caseId", v.status, v.completed_at, (${SIGNING_OPEN_SQL}) AS open,
          (SELECT count(*) FROM esign_signers s WHERE s.version_id=v.id AND s.signed_at IS NOT NULL) AS signed,
          EXISTS (SELECT 1 FROM esign_signature_images i WHERE i.version_id=v.id) AS image
        FROM esign_cases ec JOIN esign_versions v ON v.case_id=ec.id
        WHERE ec.org_id=$1 AND ec.lease_id=$2
      )
      SELECT EXISTS (SELECT 1 FROM invoices WHERE org_id=$1 AND lease_id=$2)
          OR EXISTS (SELECT 1 FROM esign_disposals WHERE org_id=$1 AND lease_id=$2)
          OR EXISTS (SELECT 1 FROM lease_signed_pdfs WHERE org_id=$1 AND lease_id=$2)
          OR EXISTS (SELECT 1 FROM audit_log WHERE org_id=$1 AND table_name='lease_paper_contracts'
                       AND event_type='paper_contract_recorded' AND new_row->>'leaseId'=$2::uuid::text)
          OR EXISTS (SELECT 1 FROM versions WHERE status IN ('fully_signed','superseded') OR completed_at IS NOT NULL) AS locked,
        EXISTS (SELECT 1 FROM versions WHERE status <> 'voided' AND (signed>0 OR image)) AS "signedBefore",
        (SELECT coalesce(sum(signed),0)::int FROM versions) AS signatures,
        (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'id',v.id,'caseId',v."caseId",'status',v.status,'open',v.open,'signed',v.signed,'image',v.image,
          'invitations',ARRAY(SELECT i.id FROM invitations i WHERE i.org_id=$1 AND i.signing_version_id=v.id
            AND i.status='pending' AND i.expires_at>clock_timestamp() ORDER BY i.id)
        ) ORDER BY v."caseId",v.id),'[]'::jsonb) FROM versions v
          WHERE v.status IN ('sent','partially_signed')) AS versions,
        ${SIGNING_TERMS_SQL} AS "preparedTerms"
      FROM leases l WHERE l.org_id=$1 AND l.id=$2`, [orgId, leaseId])).rows[0]);
  // Timestamp-only callers care about signability. A 3.0 correction must also
  // release evidence on earlier unfinished versions, even after expiry or a halt.
  const versions = facts.versions.filter(v => v.open || v.signed > 0 || v.image);
  const offer = !facts.locked ? voidEditOffer(facts.preparedTerms, versions) : undefined;
  return { ...facts, versions, open: versions.some(v => v.open), offer };
}
