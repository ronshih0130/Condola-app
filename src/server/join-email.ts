import type { Client } from "pg";
import { setPortalRole } from "./portal-invite";

/**
 * PLT-77-AC4: this contact has not joined, and the Email on the record belongs to a login whose join here was cancelled.
 * Nothing is sent there until staff enter another one. Inside a service-role transaction only, after staff admission.
 *
 * app.plt77_email_taken answers while the contact has no account. A lease gives its tenant an unused one; then the same
 * question is asked of the cancelled logins themselves. Only the connection owner reads those (as in portal-invite's
 * readLogin), so an address that the cancelled login never had, a join by LINE for example, is not refused.
 */
export async function cancelledEmailOn(client: Pick<Client, "query">, orgId: string, contactId: string): Promise<boolean> {
  const first = (await client.query<{ taken: boolean; unused: boolean }>(`SELECT app.plt77_email_taken($1,$2) AS taken,
    EXISTS (SELECT 1 FROM public.contacts c WHERE c.org_id=$1 AND c.id=$2 AND c.user_id IS NOT NULL)
      AND NOT app.mgt172_contact_joined($1,$2) AS unused`, [orgId, contactId])).rows[0];
  if (!first.unused) return first.taken;
  // One fixed read. An error ends the transaction, and SET LOCAL with it.
  await client.query("RESET ROLE");
  const taken = (await client.query<{ taken: boolean }>(`SELECT EXISTS (SELECT 1 FROM public.contacts c
      JOIN app.plt77_join_cancellations x ON x.org_id=c.org_id AND x.contact_id=c.id
      JOIN auth.users u ON u.id=x.user_id AND lower(u.email::text)=lower(btrim(c.email::text))
     WHERE c.org_id=$1 AND c.id=$2) AS taken`, [orgId, contactId])).rows[0].taken;
  await setPortalRole(client, "service_role");
  return taken;
}

export const joinEmailTakenKey = (kind: "tenant" | "owner") =>
  kind === "owner" ? "errors.joinEmailTakenOwner" as const : "errors.joinEmailTakenTenant" as const;
