import { makeT } from "@/i18n";
import { mgt169Copy } from "@/i18n/lanes/brand-v3-mgt169";
import { recordMoneyCopy } from "@/i18n/lanes/brand-v3-record-money";
import { recordMoneyEnabledForOrg } from "./b074-quick-action-access";
import { billPreviewEnabledForOrg } from "./b169-bills";
import { BILLS_PATH, billsHref, validBillMonth } from "./b169-paths";
import { companySwitchOn } from "./company-switches";
import { taipeiToday } from "./money";
import { can, noPermHref, type PermKey } from "./perms";
import type { Session } from "./types";

/** MGT-232: one link at the top of the money page, beside 「待確認繳款」. */
export type MoneyWay = { key: "bills" | "utilities" | "record"; href: string; label: string };

const UTILITIES_PATH = "/m/rent/utilities", RECORD_PATH = "/m/payments/record";

/** The pages' own two switches, from the one read of the company's switches this render already has. */
const pageSwitches = {
  bills: (orgId: string) => billPreviewEnabledForOrg(orgId, id => companySwitchOn(id, "billing_previews")),
  record: (orgId: string) => recordMoneyEnabledForOrg(orgId, id => companySwitchOn(id, "payment_results_v2")),
};

/**
 * MGT-232: the links after 「待確認繳款」, in their order. A link is here only where its page would open and this person can
 * do its work there: the route's right, the page's right and the page's switch. A switch that is off, or can't be read, is
 * no link. (The money page itself exists only with brand_v3, which both switched pages need too.) `back` is the money page with its month and tab.
 */
export async function moneyWays(session: Session, month: string, back: string, switches = pageSwitches, current = taipeiToday().slice(0, 7)): Promise<MoneyWay[]> {
  if (session.kind !== "staff" || session.needsSandbox) return [];
  const t = makeT(session.locale), may = (path: string, right: PermKey) => noPermHref(path, session) === null && can(session, right);
  const ways: MoneyWay[] = [];
  // Never a month before the current one: 「產生」 would bill again what was collected before Condola. The preview's own arrows stop there too.
  if (may(BILLS_PATH, "stmt.generate") && await switches.bills(session.orgId))
    ways.push({ key: "bills", href: validBillMonth(month) && month >= current ? billsHref(month) : BILLS_PATH, label: mgt169Copy(session.locale).billsTitle });
  // No month: at the start of a month the electricity is last month's, and the page keeps its own choice.
  if (may(UTILITIES_PATH, "leases.edit")) ways.push({ key: "utilities", href: UTILITIES_PATH, label: t("i_utility_title") });
  // The page has Chinese words only.
  if (session.locale === "zh-TW" && may(RECORD_PATH, "pay.record") && await switches.record(session.orgId))
    ways.push({ key: "record", href: `${RECORD_PATH}?from=${encodeURIComponent(back)}`, label: recordMoneyCopy.title });
  return ways;
}
