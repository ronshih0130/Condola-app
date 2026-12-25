import type { Locale } from "..";

/** 通知 in 4.0: hub brand-4.0/wave6 `d-noti*`, `te-noti*`, `ow-noti*`. Every other word is the 3.0 page's own. */
const zh = {
  unread: (n: number) => `有 ${n} 則未讀通知。`, join: "，",
  /** Staff's empty page: the main examples, not every kind (Design, 2026-12-24). */
  staffEmpty: "有租客或屋主加入、租客修改或撤回繳款回報，或有簽署待你處理時，會在此處通知你。新的繳款回報和報修，請看「今天」。",
  /** Everybody else's empty page (Design, 2026-12-24): the headline above it already says that nothing is new. */
  empty: "有新事項時會在此處通知你。",
};
const en: typeof zh = {
  unread: n => n === 1 ? "1 unread notification." : `${n} unread notifications.`, join: ", ",
  staffEmpty: "You'll be notified here when a tenant or owner joins, a tenant changes or withdraws a payment report, or a signing needs you. For new payment reports and repairs, see Today.",
  empty: "We'll notify you here when something comes up.",
};
export function brandV4NotificationsCopy(locale: Locale) { return locale === "en" ? en : zh; }
