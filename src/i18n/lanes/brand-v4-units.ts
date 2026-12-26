import type { Locale } from "..";

/** 單位與房間 in 4.0 (hub wave2 `units`; 「{月} 月已繳」 and 「{月} 月逾期未繳」 adopted by the CoS, 2026-12-22). `word` is the bill's own word of the money page. */
const copy = {
  "zh-TW": { bill: "{month} 月{word}" },
  en: { bill: "Rent for month {month}: {word}" },
};
export const brandV4UnitsCopy = (locale: Locale) => copy[locale];
