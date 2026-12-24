import { unifiedEntryAdmission } from "./entry";
import { lineTransaction } from "./login-link";
import { lineInviteJoinOn } from "./invite-join";
import type { LinePersona } from "./login-token";
import { lineHandoffBrandOn } from "./invite-handoff";

/** Anonymous login has no org yet; expose only a neutral re-entry when at least
 * one admitted tenant or owner scope has both flags. The entry still resolves identity. */
export async function lineCardEnabled(scopeOf?: { orgId: string; persona: LinePersona }, deps = {
 admit: unifiedEntryAdmission, tx: lineTransaction, join: lineInviteJoinOn, brand: lineHandoffBrandOn,
}): Promise<boolean> {
 try {
  const admission = await deps.admit(scopeOf);
  if (!admission) return false;
  return await deps.tx(async c => {
   for (const scope of admission.scopes) {
    if (await deps.join(c, scope.org_id, scope.persona) && await deps.brand(c, scope.org_id)) return true;
   }
   return false;
  });
 } catch { return false; }
}
