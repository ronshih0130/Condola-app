import type { Client } from "pg";
import { assertCustomAuthorityOn } from "../b017-custom-role-governance";
import type { MailHold } from "../mail";
import type { Session } from "../types";
import { EsignDenied, EsignUnavailable, esignEnabled, requireEsignOrganization } from "./access";
import type { LeaseCreateSigningInput } from "./create-signing";
import { joinedContactSql } from "./create-signing-state";
import { holdNotices3, mailAvailable3, MailDispatchError3 } from "./mail-v3";
import { lockPortalContact } from "../portal-invite";
import { realEmail } from "./v3";

/** MGT-158 / MGT-172 on a test environment with a daily limit: before the new-lease form writes anything, take a slot
 * for every person its signing will mail, or refuse the whole create. The caller gives back what is not sent (releaseMail). The caller asks only where a limit applies, in the
 * service_role step right before it locks these contacts; the same locks are taken here first, in the same order.
 * Same people as phase 0 of the send: tenants and, for an owner signing, current owners who have not joined.
 * Any other refusal keeps the lease, as before: the send itself stops before it creates an invitation. */
export async function holdWizardNotices3(c: Client, session: Session, signing: LeaseCreateSigningInput,
  target: { propertyId: string; tenantContactId: string; coTenants: string[]; newTenantEmail: string | null }): Promise<MailHold | undefined> {
  if (!esignEnabled() || !(await mailAvailable3(session, "signing"))) return undefined;
  try { await requireEsignOrganization(c, session, false); }
  catch (error) { if (error instanceof EsignUnavailable) return undefined; throw error; }
  await assertCustomAuthorityOn(c, session, "leases.edit");
  const tenants = [...new Set([...(target.tenantContactId ? [target.tenantContactId] : []), ...target.coTenants].map(id => id.toLowerCase()))].sort();
  for (const id of tenants) await lockPortalContact(c, id);
  const rows = await c.query<{ id: string; role: string; email: string | null }>(
    `SELECT c.id::text, 'tenant'::text AS role, c.email::text FROM contacts c
      WHERE c.org_id=$1 AND c.id=ANY($2::uuid[]) AND c.is_tenant AND c.archived_at IS NULL AND NOT ${joinedContactSql("c")}
     UNION
     SELECT c.id::text, 'owner'::text, c.email::text FROM property_owners po JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
       JOIN organizations o ON o.id=po.org_id
      WHERE $4 AND po.property_id=$3 AND po.org_id=$1 AND c.archived_at IS NULL AND NOT ${joinedContactSql("c")}
        AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
        AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)`,
    [session.orgId, tenants, target.propertyId, signing.pair === "owner_tenant"]);
  const addresses = [target.newTenantEmail, ...rows.rows.map(row => row.email)].flatMap(email => realEmail(email) ?? []);
  try { return await holdNotices3(session, addresses); }
  catch (error) {
    if (error instanceof MailDispatchError3 && !error.limit) return undefined;
    throw error instanceof MailDispatchError3 ? new EsignDenied(error.limit === "people" ? "Signers over daily mail limit" : "Daily mail limit") : error;
  }
}
