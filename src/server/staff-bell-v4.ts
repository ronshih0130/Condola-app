import { brandV4EnabledForOrg } from "./brand-v4";
import { centerSessionAdmission } from "./notification-center";
import type { Session } from "./types";

/**
 * Brand 4.0, row B4: staff's bell in the shell, under the same admission as the page it opens (as for tenants and owners).
 * With brand_v4 off nothing is asked and there is no bell; a failed read hides the bell, never the shell.
 */
export async function staffBellV4(session: Session): Promise<boolean> {
  if (!await brandV4EnabledForOrg(session.orgId)) return false;
  const admission = await centerSessionAdmission(session).catch(() => "disabled" as const);
  return admission === "enabled" || admission === "busy";
}
