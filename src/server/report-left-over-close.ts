import type { Locale } from "@/i18n";
import { leftOverCopy } from "@/i18n/lanes/brand-v3-left-over";
import { fill } from "@/i18n/lanes/brand-v3-taipower";
import { moneyLabel } from "./format";
import type { MonthLeft } from "./report-left-over-rules";

// Apart from the rules, because the checklist of 月結 is also built for the browser, where nothing may load the database.
/** AC10: the line on 月結. Amounts nobody can read, or in several currencies, are never left out without a word. */
export function closeLeftText(left: MonthLeft | "unreadable", locale: Locale): string | null {
  const c = leftOverCopy(locale);
  if (left === "unreadable" || left.some(row => row.left === "older" || row.left === "unreadable")) return c.closeUnreadable;
  const open = left.filter(row => row.left !== "0");
  if (!open.length) return null;
  if (new Set(open.map(row => row.currency)).size > 1) return c.closeUnreadable;
  const owners = new Set(open.map(row => row.ownerId)).size, total = moneyLabel(String(open.reduce((sum, row) => sum + BigInt(row.left), BigInt(0))), open[0].currency, locale);
  return fill(owners === 1 ? c.closeOne : c.closeSeveral, { n: String(owners), total });
}
