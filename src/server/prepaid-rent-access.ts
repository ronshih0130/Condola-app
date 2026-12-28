import { recordMoneyEnabledForOrg } from "./b074-quick-action-access";
import { recordMoneyBackHref } from "./b074-record-money";
import { billPostingEnabledForOrg } from "./b169-bills";
import { brandV3EnabledForOrg } from "./brand-v3";
import { fullBillEnabledForOrg } from "./j32-full-bill-preview";
import { can } from "./perms";
import type { Session } from "./types";

/** MGT-245: the page exists where both 「記錄收到的錢」 and the complete 「帳單預覽」 do. A failed look-up is no. */
export async function prepaidSwitchesOn(orgId: string): Promise<boolean> {
  return await brandV3EnabledForOrg(orgId) === true && await recordMoneyEnabledForOrg(orgId) && await billPostingEnabledForOrg(orgId) && await fullBillEnabledForOrg(orgId);
}
/** AC1: an administrator or accountant who may both make bills and record payments. */
export const mayPrepay = (session: Session) => session.kind === "staff" && !session.needsSandbox && ["admin", "accountant"].includes(session.role ?? "")
  && can(session, "pay.record") && can(session, "stmt.generate");

const PATH = "/m/payments/prepaid";
export function prepaidHref({ lease, from }: { lease?: string; from?: string }): string {
  const query = new URLSearchParams({ ...(lease ? { lease } : {}), ...(from ? { from } : {}) });
  return query.size ? `${PATH}?${query}` : PATH;
}
/** 「取消」 and 「返回」: as in 「記錄收到的錢」, and also back to that page itself. */
export const prepaidBackHref = (from: unknown) => typeof from === "string" && /^\/m\/payments\/record(?:\?[^\\]*)?$/.test(from) ? from : recordMoneyBackHref(from);
/** Where 「記錄預繳租金」 leads, or null when this person has no link. */
export async function prepaidLink(session: Session, to: { lease?: string; from?: string }): Promise<string | null> {
  return mayPrepay(session) && await prepaidSwitchesOn(session.orgId).catch(() => false) ? prepaidHref(to) : null;
}
