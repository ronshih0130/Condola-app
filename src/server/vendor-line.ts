import type { T } from "../i18n";
import { VENDOR_CATEGORIES, VENDOR_CATEGORY_KEY, vendorMenuLabel } from "./vendor-repair-rules";

/** A vendor as 派工 lists one (vendorOption, which needs that page's actions): the name, the trade and, where known, the month of the last job. */
export function vendorLine(vendor: { name: string; trade: string; lastOn: string | null }, t: T) {
  const tradeKey = VENDOR_CATEGORY_KEY[vendor.trade as (typeof VENDOR_CATEGORIES)[number]];
  const trade = tradeKey ? t(tradeKey) : vendor.trade;
  const menu = vendorMenuLabel({ name: vendor.name, trade, lastOn: vendor.lastOn });
  if (menu.key === "i_vendor_option_past") {
    return t(menu.key, { name: menu.name, trade: menu.trade, year: menu.year, month: menu.month });
  }
  if (menu.key === "i_vendor_option") return t(menu.key, { name: menu.name, trade: menu.trade });
  return menu.name;
}
