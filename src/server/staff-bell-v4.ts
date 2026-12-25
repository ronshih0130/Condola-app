import { brandV4EnabledForOrg } from "./brand-v4";
import { companySwitchOn } from "./company-switches";
import type { Session } from "./types";

/**
 * Brand 4.0, row B4: staff's bell in the shell. It asks nothing of its own: the company's switches are the one read the
 * shell already made for this render. The page behind it (centerSessionAdmission) decides again who may open it; an
 * assigned custom role is refused there, so it has no bell. A failed read hides the bell, never the shell.
 */
export async function staffBellV4(session: Session): Promise<boolean> {
  if (session.kind !== "staff" || (session.customRole && session.customRole.assigned !== false)) return false;
  return await brandV4EnabledForOrg(session.orgId) && await companySwitchOn(session.orgId, "notification_center_v2").catch(() => false);
}
