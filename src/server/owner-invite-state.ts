import { effectiveReadOptions, guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { maybe, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import { ownerInviteStatusOn } from "./portal-invite";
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
    const pending = await maybe<{ kind: "owner" | "tenant" }>(client,
      `SELECT kind::text FROM invitations
        WHERE org_id = $2 AND contact_id = $1 AND status = 'pending'
          AND kind IN ('owner', 'tenant') AND expires_at > clock_timestamp()
        LIMIT 1`, [id, session.orgId]);
    const invitation = session.kind === "staff" && can(session, "props.edit") && pending?.kind !== "tenant"
      ? await ownerInviteStatusOn(client, session.orgId, id) : null;
    return {
      revision: owner.revision,
      open: pending?.kind === "owner" && invitation?.joined === false,
      withdrawn: Boolean(invitation?.withdrawn && !invitation.joined && !pending),
    };
  }, true), requireOrgScope(session), effectiveReadOptions(session));
}
