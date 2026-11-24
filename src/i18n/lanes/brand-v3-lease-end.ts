import type { Locale } from "../index";
import { leaseEndCopy as sharedLeaseEndCopy } from "./b124-lease-end";

// B-125 R16-TONE, 繳款與帳務: preserve the shared lane for v2 callers.
export function leaseEndCopy(locale: Locale) {
  const copy = sharedLeaseEndCopy(locale);
  return { ...copy, note: locale === "zh-TW"
    ? "此筆將不再計入應收款項。租客會看到此筆已停止收取，但看不到原因。"
    : copy.note };
}
