import type { Client } from "pg";
import { asService } from "./b109b-run-split";
import { SIGNING_TERMS_SQL } from "./esign/lease-terms";
import { leaseSigningOpenOn } from "./portal-invite";

/** MGT-188. Only after admitting this lease. Repeat after taking its write lock,
 * in a fresh statement so an invoice or signature committed during the wait counts.
 * S3b writes the recording audit and activates the lease in the same transaction.
 * Its private contract tables are gateway-only, even for service_role. */
export async function leaseTermsFactsOn(client: Client, orgId: string, leaseId: string) {
  const facts = await asService(client, async () => (await client.query<{
    locked: boolean; voidedSigned: boolean; signatures: number; preparedTerms: string;
  }>(`WITH versions AS (
        SELECT v.id, v.status, v.completed_at,
          (SELECT count(*) FROM esign_signers s WHERE s.version_id=v.id AND s.signed_at IS NOT NULL) AS signed,
          EXISTS (SELECT 1 FROM esign_signature_images i WHERE i.version_id=v.id) AS image
        FROM esign_cases ec JOIN esign_versions v ON v.case_id=ec.id
        WHERE ec.org_id=$1 AND ec.lease_id=$2
      )
      SELECT EXISTS (SELECT 1 FROM invoices WHERE org_id=$1 AND lease_id=$2)
          OR EXISTS (SELECT 1 FROM lease_signed_pdfs WHERE org_id=$1 AND lease_id=$2)
          OR EXISTS (SELECT 1 FROM audit_log WHERE org_id=$1 AND table_name='lease_paper_contracts'
                       AND event_type='paper_contract_recorded' AND new_row->>'leaseId'=$2::uuid::text)
          OR EXISTS (SELECT 1 FROM versions WHERE status IN ('fully_signed','superseded') OR completed_at IS NOT NULL) AS locked,
        EXISTS (SELECT 1 FROM versions WHERE status='voided' AND (signed>0 OR image)) AS "voidedSigned",
        (SELECT coalesce(sum(signed),0)::int FROM versions) AS signatures,
        ${SIGNING_TERMS_SQL} AS "preparedTerms"
      FROM leases l WHERE l.org_id=$1 AND l.id=$2`, [orgId, leaseId])).rows[0]);
  return { ...facts, open: !facts.locked && await leaseSigningOpenOn(client, orgId, leaseId) };
}
