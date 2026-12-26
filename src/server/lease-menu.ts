import { companySwitchOn } from "./company-switches";
import { can } from "./perms";
import type { Session } from "./types";

/**
 * Whether the menus leave out 租約. While daily_ops_panel is on, /m/leases is the list of readMgt175List, which asks for
 * leases.edit; without that right the entry only led to 「你沒有查看此頁的權限」. With the switch off, the older list opens
 * for everyone with props.view, and the entry stays. The page decides again who may open it, and one lease keeps its own
 * rule. The switch is part of the one read the shell already made for this render; if it fails, the entry stays.
 */
export async function leaseListClosed(session: Session): Promise<boolean> {
  if (session.kind !== "staff" || can(session, "leases.edit")) return false;
  return companySwitchOn(session.orgId, "daily_ops_panel").catch(() => false);
}
