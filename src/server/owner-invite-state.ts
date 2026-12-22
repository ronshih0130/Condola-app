import { effectiveReadOptions, guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { maybe, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import { contactInviteStatusOn } from "./portal-invite";
import type { Session } from "./types";

/** MGT-160-AC10. What the owner page needs to warn before a correction and to
 * say afterwards that the old invitation is gone. Same access as ownerEditor. */
export async function ownerInviteState(session: Session, id: string) {
  session = await guardEffectiveSession(session, "props.edit");
  return tx(session.userId, async (client) => withEffectiveReadAuthority(client, session, "props.edit", async () => {
    const owner = await maybe<{ revision: string }>(client,
      `SELECT updated_at::text AS revision FROM contacts
        WHERE id = $1 AND org_id = $2 AND is_owner AND archived_at IS NULL`, [id, session.orgId]);
    if (!owner) return null;
    const invitation = session.kind === "staff" && can(session, "props.edit")
      ? await contactInviteStatusOn(client, session.orgId, id, "authenticated") : null;
    return {
      revision: owner.revision,
      open: Boolean(invitation?.open && !invitation.joined),
      withdrawn: Boolean(invitation?.kind === "owner" && invitation.withdrawn && !invitation.joined),
    };
  }, true), requireOrgScope(session), effectiveReadOptions(session));
}
