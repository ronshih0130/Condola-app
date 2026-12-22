import type { Connection } from "./repo";
import { EsignDenied } from "./access";

// Fixed evidence label, never the private reason. An AC2 resend always needs a new file.
export const TERMS_CORRECTED = "Lease terms corrected";

// MGT-188-AC3. Same projection on the send form, in the create transaction,
// and under the send lock. Stable party order, no invite/login or audit fields.
export const SIGNING_TERMS_SQL = `encode(sha256(convert_to(jsonb_build_array(
  l.org_id, l.id, l.property_id, l.unit_id, l.target_room_id, l.target_unit_id,
  (SELECT o.name FROM organizations o WHERE o.id=l.org_id),
  (SELECT jsonb_build_array(p.name,p.address_display) FROM properties p WHERE p.org_id=l.org_id AND p.id=l.property_id),
  (SELECT u.label FROM units u WHERE u.org_id=l.org_id AND u.id=l.unit_id),
  (SELECT r.label FROM rooms r WHERE r.org_id=l.org_id AND r.id=l.target_room_id),
  l.start_date, l.end_date, l.rent_amount_minor, l.rent_frequency, l.deposit_amount_minor,
  l.deposit_months, l.currency, l.due_day, l.prorate_first_period,
  (SELECT jsonb_agg(jsonb_build_array(lp.role,c.id,c.display_name) ORDER BY lp.role,c.id)
     FROM lease_parties lp JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    WHERE lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role IN ('primary','co_tenant') AND c.archived_at IS NULL),
  (SELECT jsonb_agg(jsonb_build_array(c.id,c.display_name) ORDER BY c.id)
     FROM property_owners po JOIN contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
     JOIN organizations o ON o.id=po.org_id
    WHERE po.org_id=l.org_id AND po.property_id=l.property_id AND c.archived_at IS NULL
      AND po.effective_from <= (statement_timestamp() AT TIME ZONE o.timezone)::date
      AND (po.effective_to IS NULL OR po.effective_to > (statement_timestamp() AT TIME ZONE o.timezone)::date))
)::text,'UTF8')), 'hex')`;

export async function signingTermsOn(c: Connection, orgId: string, leaseId: string) {
  const row = (await c.query<{ terms: string }>(
    `SELECT ${SIGNING_TERMS_SQL} AS terms FROM leases l WHERE l.org_id=$1 AND l.id=$2`, [orgId, leaseId])).rows[0];
  if (!row?.terms) throw new EsignDenied("Unavailable");
  return row.terms;
}

export function checkSigningTerms(expected: unknown, current: string) {
  if (typeof expected !== "string" || !expected || expected !== current) throw new EsignDenied("Lease terms changed");
}
