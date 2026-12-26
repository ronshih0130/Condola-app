import type { T } from "../i18n";
import { VENDOR_CATEGORIES, VENDOR_CATEGORY_KEY, vendorMenuLabel } from "./vendor-repair-rules";

/** The day of the last repair of vendor `c` in its own company. */
export const VENDOR_LAST_ON_SQL = `(
                SELECT to_char(
                         max(coalesce(t.completed_on, t.scheduled_on, (t.updated_at AT TIME ZONE 'Asia/Taipei')::date)),
                         'YYYY-MM-DD'
                       )
                  FROM maintenance_tickets t
                 WHERE t.org_id = c.org_id
                   AND t.assigned_vendor_contact_id = c.id
              )`;

/** A vendor where staff choose one, in 派工 and on an expense: the name, the trade and, where known, the month of the last job. */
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
