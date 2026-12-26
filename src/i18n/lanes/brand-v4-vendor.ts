import type { Locale } from "../index";

/** Brand 4.0, the vendor's job page opened by link (hub wave5 `v-*`). Everything else on it is said with the sentences 3.0 already has. */
const copy = {
  "zh-TW": {
    home: "租客會在家。", homeWhen: "租客會在家，方便{slots}。",
    accepted: "已接受工單，請與租客約定到場時間。",
    noPhone: "租客沒有留手機，請從他方便的時段挑一個時間送出。",
    reopenIn: "{company} 7 天內可以重開。", close: "關閉",
  },
  en: {
    home: "The tenant will be home.", homeWhen: "The tenant will be home: {slots}.",
    accepted: "You took this work order. Please arrange a time with the tenant.",
    noPhone: "The tenant left no mobile number. Please send one of the times that suit them.",
    reopenIn: "{company} can reopen this within 7 days.", close: "Close",
  },
} as const;
export type BrandV4VendorCopy = (typeof copy)["zh-TW"] | (typeof copy)["en"];
export function brandV4VendorCopy(locale: Locale): BrandV4VendorCopy { return copy[locale]; }
