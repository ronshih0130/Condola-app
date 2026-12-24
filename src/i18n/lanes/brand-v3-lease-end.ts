import type { Locale } from "../index";
import { leaseEndCopy as sharedLeaseEndCopy } from "./b124-lease-end";

// B-125 R16-TONE, 繳款與帳務 (tone-formal-r16, Ron 2026-11-23 「A」: built pages too): the stop-collection note is only
// here, the one lane the copy guard exempts for its exact approved wording; the shared lane no longer carries the pre-r16 text.
export function leaseEndCopy(locale: Locale) {
  const copy = sharedLeaseEndCopy(locale);
  return { ...copy, note: locale === "zh-TW"
    ? "此筆將不再計入應收款項。租客會看到此筆已停止收取，但看不到原因。"
    : "It will no longer count as money to collect. The tenant can see it is no longer asked for, not the reason.",
    // MGT-157-AC8a: a stopped bill can't be opened again.
    final: locale === "zh-TW" ? "確定後無法復原，之後收到的款項也無法記錄在此筆帳單。"
      : "This can't be undone, and money you receive later can't be recorded on this bill." };
}
