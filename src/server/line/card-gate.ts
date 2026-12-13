import { unifiedEntryAdmission } from "./entry";
import { lineTransaction } from "./login-link";
import { lineJoinEnabledOn } from "./invite-join";
import { lineHandoffBrandOn } from "./invite-handoff";

/** Anonymous login has no org yet; expose only a neutral re-entry when at least
 * one admitted tenant scope has both flags. The entry still resolves identity. */
export async function lineCardEnabled(orgId?: string, deps = {
 admit: unifiedEntryAdmission, tx: lineTransaction, join: lineJoinEnabledOn, brand: lineHandoffBrandOn,
}): Promise<boolean> {
 try {
  const admission = await deps.admit(orgId ? { orgId, persona: "tenant" } : undefined);
  if (!admission) return false;
  return await deps.tx(async c => {
   for (const scope of admission.scopes) {
    if (scope.persona === "tenant" && await deps.join(c, scope.org_id) && await deps.brand(c, scope.org_id)) return true;
   }
   return false;
  });
 } catch { return false; }
}
