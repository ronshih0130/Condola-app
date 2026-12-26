import type { Client } from "pg";

/**
 * PLT-77-AC4: this contact has not joined, and the Email on the record belongs to a login whose join here was cancelled.
 * Nothing is sent there until staff enter another one. Service role only, after staff admission.
 *
 * app.plt77_email_taken answers while the contact has no account. A lease gives its tenant an unused one, so the
 * accepted invitation of the earlier join is read as well: it keeps the address that joined.
 */
export async function cancelledEmailOn(client: Pick<Client, "query">, orgId: string, contactId: string): Promise<boolean> {
  return (await client.query<{ taken: boolean }>(`SELECT ${cancelledEmailSql("$1::uuid", "$2::uuid")} AS taken`, [orgId, contactId])).rows[0]?.taken !== false;
}

/** The same question inside another statement. `org` and `contact` are SQL, never input. */
export const cancelledEmailSql = (org: string, contact: string) => `(app.plt77_email_taken(${org},${contact}) OR EXISTS (SELECT 1 FROM public.contacts c
    JOIN public.invitations a ON a.org_id=c.org_id AND a.contact_id=c.id AND a.kind IN ('owner','tenant') AND a.status='accepted'
      AND a.accepted_by IS DISTINCT FROM c.user_id AND lower(btrim(a.email::text))=lower(btrim(c.email::text))
   WHERE c.org_id=${org} AND c.id=${contact} AND NOT app.mgt172_contact_joined(c.org_id,c.id)
     AND jsonb_array_length(app.plt77_join_state(c.org_id,c.id)->'cancellations')>0))`;

export const joinEmailTakenKey = (kind: "tenant" | "owner") =>
  kind === "owner" ? "errors.joinEmailTakenOwner" as const : "errors.joinEmailTakenTenant" as const;
