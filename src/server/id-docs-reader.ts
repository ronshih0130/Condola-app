import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { DEFAULT_RETENTION_DAYS, type IdCheckView, type IdDocType, type IdReviewStatus, type IdSlot } from "@/lib/idv";
import { maybe, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import type { Session } from "./types";

type CheckRow = {
  lease_id: string;
  contact_id: string;
  tenant_name: string;
  firm_name: string;
  document_id: string | null;
  review_status: IdReviewStatus | null;
  doc_type: IdDocType | null;
  number_masked: string | null;
  uploaded_at: string | null;
  return_reason: string | null;
  is_sample: boolean | null;
  slots: string[] | null;
};

function asCheck(row: CheckRow): IdCheckView {
  const status = row.review_status ?? "missing";
  const slots = (row.slots ?? []).filter((slot): slot is IdSlot => slot === "front" || slot === "back" || slot === "selfie");
  return {
    documentId: row.document_id,
    status,
    docType: row.doc_type,
    numberMasked: row.number_masked,
    uploadedAt: row.uploaded_at,
    returnReason: row.return_reason,
    isSample: Boolean(row.is_sample),
    ready: status === "pending_review" || status === "checked",
    retentionDays: DEFAULT_RETENTION_DAYS,
    tenantName: row.tenant_name,
    firmName: row.firm_name,
    leaseId: row.lease_id,
    contactId: row.contact_id,
    slots,
  };
}

const CHECK_SQL = `SELECT l.id::text AS lease_id, c.id::text AS contact_id, c.display_name AS tenant_name,
            o.name AS firm_name,
            d.id::text AS document_id, d.review_status::text AS review_status, d.doc_type::text AS doc_type,
            d.number_masked, coalesce(d.accepted_upload_at, d.consent_accepted_at, d.created_at)::text AS uploaded_at, d.return_reason, d.is_sample,
            (SELECT coalesce(array_agg(p.slot ORDER BY p.slot), '{}')
               FROM identity_document_photos p WHERE p.document_id = d.id) AS slots
       FROM leases l
       JOIN organizations o ON o.id = l.org_id
       JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary'
       JOIN contacts c ON c.id = lp.contact_id
       LEFT JOIN identity_documents d
         ON d.contact_id = c.id AND d.deleted_at IS NULL AND (d.lease_id = l.id OR d.lease_id IS NULL)
      WHERE l.id = $1
      ORDER BY (d.lease_id IS NOT DISTINCT FROM l.id) DESC, d.created_at DESC NULLS LAST
      LIMIT 1`;

export async function loadLeaseIdCheck(session: Session, leaseId: string) {
  session = await guardEffectiveSession(session, "leases.edit");
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "leases.edit", async () => {
    const row = await maybe<CheckRow>(client, CHECK_SQL, [leaseId]);
    return row ? asCheck(row) : null;
  }), requireOrgScope(session));
}
