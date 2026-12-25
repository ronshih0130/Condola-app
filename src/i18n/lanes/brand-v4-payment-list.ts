import type { Locale } from "..";

/** 繳款紀錄's own words in Brand 4.0 (hub brand-4.0/wave6/NOTES-money.md, 「新字」; Design 2026-12-24). */
const zh = { waitingFirst: "繳款紀錄，待核對的排在最前面。", reverse: "沖銷此筆繳款", reverseNeeds: "沖銷需要以下角色：{roles}", emptyReason: "租客回報繳租後，會列在此處，待你確認。" };
const en: typeof zh = { waitingFirst: "Payment status, with those awaiting your confirmation first.", reverse: "Reverse this payment", reverseNeeds: "Reversing a payment needs one of these roles: {roles}", emptyReason: "" };
export const brandV4PaymentListCopy = (locale: Locale) => locale === "en" ? en : zh;
