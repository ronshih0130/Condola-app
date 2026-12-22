import type { Client } from "pg";
import { svc } from "./db";
import { logServerError } from "./errors";
import { esignEnabled } from "./esign/access";
import { signingMailHref } from "../lib/signing-mail";
import { hashInviteToken, SIGNING_OPEN_SQL, withServiceRole } from "./portal-invite";

/**
 * OWN-37-AC4 / TEN-60-AC8. The one signing an invitation was sent for: bound by the server when the lease went out,
 * still open, before its deadline, and with this invitation's contact still a party of that lease. Everything about the
 * place comes from that signing's own lease. Any other invitation has no row here and keeps its usual page and landing.
 */
const boundSigningSql = () => `invitations i
  JOIN esign_versions v ON v.id=i.signing_version_id AND v.state->>'v3'='true' AND v.sign_by IS NOT NULL
  JOIN esign_cases ec ON ec.id=v.case_id AND ec.org_id=i.org_id
  JOIN leases l ON l.id=ec.lease_id AND l.org_id=i.org_id AND l.status<>'cancelled'
  JOIN properties p ON p.id=l.property_id AND p.org_id=i.org_id
  JOIN organizations o ON o.id=i.org_id AND o.feature_flags->'esign'='true'::jsonb AND o.feature_flags->'brand_v3'='true'::jsonb
 WHERE ${SIGNING_OPEN_SQL}
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v.state->'pendingSigners','[]'::jsonb)) s
     WHERE s->>'invitationId'=i.id::text AND s->>'contactId'=i.contact_id::text AND s->>'role'=i.kind::text)
   AND CASE i.kind::text
     WHEN 'tenant' THEN i.lease_id=l.id AND EXISTS (SELECT 1 FROM lease_parties lp WHERE lp.org_id=i.org_id
       AND lp.lease_id=l.id AND lp.contact_id=i.contact_id AND lp.role IN ('primary','co_tenant'))
     WHEN 'owner' THEN EXISTS (SELECT 1 FROM property_owners po WHERE po.org_id=i.org_id
       AND po.property_id=l.property_id AND po.owner_contact_id=i.contact_id
       AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
       AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date))
     ELSE false END`;

export type InviteSigning = { property: string; signBy: string; timezone: string };

/** For the invitation page, after it found the invitation ready. Never a name, amount, date of the lease, file or signer. */
export async function describeInviteSigning(token: string, kind: "tenant" | "owner"): Promise<InviteSigning | null> {
  if (!esignEnabled()) return null;
  try {
    const row = (await svc(null, c => c.query<{ property: string; sign_by: Date; timezone: string }>(
      `SELECT p.name AS property, v.sign_by, o.timezone FROM ${boundSigningSql()}
         AND i.code_hash=$1 AND i.kind::text=$2 AND i.status='pending' AND i.expires_at > clock_timestamp()`,
      [hashInviteToken(token), kind]))).rows[0];
    return row ? { property: row.property, signBy: row.sign_by.toISOString(), timezone: row.timezone } : null;
  } catch {
    // Presentation only, like the identity line: a failed read shows today's page.
    return null;
  }
}

const landingOn = async (c: Pick<Client, "query">, invitationId: string, userId: string) => {
  const row = (await c.query<{ kind: string; lease_id: string; case_id: string; version_id: string }>(
    `SELECT i.kind::text, l.id::text AS lease_id, ec.id::text AS case_id, v.id::text AS version_id FROM ${boundSigningSql()}
       AND i.id=$1 AND i.status='accepted' AND i.accepted_by=$2`, [invitationId, userId])).rows[0];
  // A tenant may already have another lease here, so theirs goes through the signing's own address (TEN-63-AC3).
  return row ? row.kind === "owner" ? `/o/leases/${row.lease_id}/esign` : signingMailHref({ caseId: row.case_id, versionId: row.version_id }) : null;
};

/** Where the person who accepted this invitation goes first, or null for the usual home. Read from the accepted row only. */
export async function acceptedInviteLanding(invitationId: string, userId: string): Promise<string | null> {
  if (!esignEnabled()) return null;
  try {
    return await svc(null, c => landingOn(c, invitationId, userId));
  } catch (error) {
    // The person has already joined; the signing also waits on their home page.
    logServerError("invite.signing-landing", error);
    return null;
  }
}

/** The same answer inside the LINE join's own transaction, where the acceptance is not committed yet. */
export async function acceptedInviteLandingOn(client: Client, invitationId: string, userId: string): Promise<string | null> {
  if (!esignEnabled()) return null;
  return withServiceRole(client, () => landingOn(client, invitationId, userId), "reset");
}
