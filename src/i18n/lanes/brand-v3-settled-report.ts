import type { Locale } from "../index";
import { monthName } from "./brand-v3-taipower";

// MGT-236 (adopted, CoS 2026-12-24), hub 07-brand/brand-3.0-1113/stories.md. Money of a move-out settlement in the owner's report: AC7 and AC12.
// Neither the report nor any notice names the deposit (OWN-25-AC1). Months come as 「12 月」 / "December" and amounts with their currency.
const zh = {
  rent: "{month}租金（退租結算）", utility: "電費（退租結算）", other: "其他費用（退租結算）",
  open: "{property}的退租結算已更正。先前計入的租金尚有 {amount} 未扣回，將從之後的月報扣除，管理費也會一併調整。",
  openNoFee: "{property}的退租結算已更正。先前計入的租金尚有 {amount} 未扣回，將從之後的月報扣除。",
};
const en: typeof zh = {
  rent: "{month} rent (move-out settlement)", utility: "Electricity (move-out settlement)", other: "Other charges (move-out settlement)",
  open: "The move-out settlement for {property} was corrected. {amount} of rent counted earlier is still to be taken back and will be deducted from later reports, with the management fee adjusted to match.",
  openNoFee: "The move-out settlement for {property} was corrected. {amount} of rent counted earlier is still to be taken back and will be deducted from later reports.",
};
const copy = { "zh-TW": zh, en };

export type SettledLine = { settled?: "rent" | "utility" | "other"; month?: string };
/** AC7: the row's name; null for any other row. */
export const settledName = (line: SettledLine, locale: Locale) =>
  line.settled ? copy[locale][line.settled].replace("{month}", () => line.month ? monthName(line.month, locale) : "").trim() : null;
/** AC12: what the owner reads while rent is still to be taken back. `amount` is written already. */
export const settledOpenText = (open: { property: string; fee: boolean }, amount: string, locale: Locale) =>
  copy[locale][open.fee ? "open" : "openNoFee"].replace("{property}", () => open.property).replace("{amount}", () => amount);
