import type { Locale } from "../index";

/** Brand 4.0 新增支出 (hub wave6 `po-new*`; words approved by Design 2026-12-24). Every other word is 3.0's. */
const saves = {
  "zh-TW": "儲存後會直接記帳，由屋主負擔，並計入屋主報表。",
  en: "Saving records it right away. The owner pays, and it counts in the owner's report.",
};
export const expenseSavesText = (locale: Locale) => saves[locale];
