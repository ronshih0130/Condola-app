import type { Locale } from "..";

/** 「去繳款」: approved by Ron with direction C (hub core-journey-1222/README.md). EN is a draft translation. */
export function brandV4TenantCopy(locale: Locale) {
  return { goPay: locale === "en" ? "Go to payment" : "去繳款" };
}
