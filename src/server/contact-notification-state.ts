import { tx } from "./db";
import { asService } from "./b109b-run-split";
import { guardEffectiveSession, customAuthorityAllowsOn, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { requireOrgScope } from "./org-guard";
import { can, type PermKey } from "./perms";
import type { Session } from "./types";

/** PLT-55-AC11. The card reader first admits the exact contact. Revalidate
 * its existing permission and contact visibility in an authenticated snapshot. */
async function readContactNotificationOff(
  admitted: Session, key: PermKey, persona: "tenant" | "owner" | "vendor", contactId: string,
): Promise<boolean> {
  if (admitted.kind !== "staff") return false;
  try {
    return await tx(admitted.userId, client => withEffectiveReadAuthority(client, admitted, key, async () => {
      if (persona !== "vendor" && (!can(admitted, "tenants.contact")
        || !await customAuthorityAllowsOn(client, admitted, "tenants.contact"))) return false;
      const contact = await client.query(
        `SELECT id FROM public.contacts WHERE org_id=$1 AND id=$2 AND archived_at IS NULL
         AND CASE $3 WHEN 'tenant' THEN is_tenant WHEN 'owner' THEN is_owner WHEN 'vendor' THEN is_vendor ELSE false END`,
        [admitted.orgId, contactId, persona],
      );
      if (!contact.rows.length) return false;
      const result = await asService(client, () => client.query<{ allowed: boolean }>(
        "SELECT app.b120_category_allowed($1,$2,$3,'handoff_action') AS allowed",
        [admitted.orgId, persona, contactId],
      ));
      return result.rows[0]?.allowed === false;
    }), requireOrgScope(admitted), { readOnly: true, isolation: "repeatable read" });
  } catch {
    return false;
  }
}

export async function readTenantContactNotificationOff(session: Session, contactId: string): Promise<boolean> {
  try {
    const admitted = await guardEffectiveSession(session, "props.view");
    if (!can(admitted, "props.view")) return false;
    return await readContactNotificationOff(admitted, "props.view", "tenant", contactId);
  } catch { return false; }
}

export async function readOwnerContactNotificationOff(session: Session, contactId: string): Promise<boolean> {
  try {
    const admitted = await guardEffectiveSession(session, "props.edit");
    return await readContactNotificationOff(admitted, "props.edit", "owner", contactId);
  } catch { return false; }
}

export async function readVendorContactNotificationOff(session: Session, contactId: string): Promise<boolean> {
  try {
    const admitted = await guardEffectiveSession(session, "tickets.update");
    return await readContactNotificationOff(admitted, "tickets.update", "vendor", contactId);
  } catch { return false; }
}
