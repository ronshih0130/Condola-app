import { brandV4EnabledForOrg } from "./brand-v4";
import { companySwitchOn } from "./company-switches";
import { can } from "./perms";
import type { Session } from "./types";

/**
 * Brand 4.0: whether the menus leave out 銀行對帳. While the company's bank matching is off, /m/bank is the older import
 * page; its address still works, but no 4.0 menu leads there. It asks nothing of its own: the company's switches are the
 * one read the shell already made for this render. The page decides again who may open it. A failed read leaves the entry
 * out. Without brand_v4 the menus are the ones of 3.0.
 */
export async function bankMenuOffV4(session: Session): Promise<boolean> {
  if (session.kind !== "staff" || !can(session, "bank.reconcile")) return false;
  return await brandV4EnabledForOrg(session.orgId) && !await companySwitchOn(session.orgId, "bank_matching").catch(() => false);
}
