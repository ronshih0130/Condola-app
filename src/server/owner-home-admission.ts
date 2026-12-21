import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { maybe, svc } from "./db";
import { assertIdentifiers } from "./repair-approval-rules";
import type { Session } from "./types";

// Kept apart from repair-approval.ts on purpose: that service is pinned to the contracted B-013 gateways
// (repair-approval.gateway.test.ts). This module only answers whether the owner home should call them at all.
/** The admission rule of app.b013_actor, read as a boolean for this session's own user only: an active org
 * member, or an owner contact with a current owner authority on a non-archived property (org-local dates).
 * The owner home uses it before the pending gateway: an owner with no current property has nothing to approve,
 * while b013_actor refuses that owner with 42501, which the home could only show as a load failure.
 * Read with the service role, as `run` reads, so RLS can never make an admitted owner look unadmitted. */
export const APPROVAL_ACTOR_ADMITTED_SQL = `SELECT EXISTS (
   SELECT 1 FROM public.org_members m WHERE m.org_id=$1 AND m.user_id=$2 AND m.status::text='active'
 ) OR EXISTS (
   SELECT 1 FROM public.property_owners po
   JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
   JOIN public.properties pr ON pr.org_id=po.org_id AND pr.id=po.property_id
   JOIN public.organizations o ON o.id=po.org_id
   WHERE po.org_id=$1 AND c.user_id=$2 AND c.is_owner AND c.archived_at IS NULL AND pr.archived_at IS NULL
     AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
     AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date)
 ) AS admitted`;
export async function approvalActorAdmitted(input: Session): Promise<boolean> {
  const session = await guardEffectiveSession(input, null);
  assertIdentifiers(session.userId, session.orgId);
  return svc(session.userId, async (client) =>
    (await maybe<{ admitted: boolean }>(client, APPROVAL_ACTOR_ADMITTED_SQL, [session.orgId, session.userId]))?.admitted === true);
}
